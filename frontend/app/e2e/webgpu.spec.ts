import type { BrowserContext, Locator, Page } from '@playwright/test';
import { atlasAtRest, atlasStats, lassoBetween, placeOf, type AtlasStats } from './atlas-map';
import {
	backingRatio,
	dotWidth,
	drawnPixels,
	drawnSpanClearOf,
	emulatePixelRatio,
	moveToScreenOfRatio,
	offTheScreensPixels,
	pixelAt,
	pixelsIn,
	removeScreens,
} from './canvas-pixels';
import { graphDrawn } from './graph-drawn';
import { ITEMS, NONE } from './mock-query';
import { EDGE } from './ports';
import { png } from './png';
import { emulateOpenerWithoutFrames, popOut, whileOpenerRendersNothing } from './popout';
import { panelRow } from './rail';
import { asRecording, serveFilm } from './recording';
import { storeReading } from './readings';
import { newView, pickerOf, sharedLink } from './view-picker';
import {
	animationFrames,
	callsOf,
	entered,
	expect,
	person,
	signIn,
	slowly,
	test,
	watchCsp,
} from './session';
import {
	footer,
	footerBoxes,
	groupsAsDrawn,
	narrow,
	openMore,
	overlap,
	shown,
	slowLoad,
	toolbar as tools,
	toolbarBoxes,
	widen,
} from './panel';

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

	await expect(shown(page, 'Atlas')).toContainText('60 points');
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

	// Each point is drawn where its row says it is: the stand-in's first three, one of each cluster, clear of the rest.
	await atlasAtRest(page);
	const { camera } = (await atlasStats(page))!;
	const at = (await canvas.boundingBox())!;
	const colouredAt = async (x: number, y: number): Promise<boolean> => {
		const clip = {
			x: Math.round(at.x + at.width / 2 + (x - camera.x) * camera.scale) - 1,
			y: Math.round(at.y + at.height / 2 + (y - camera.y) * camera.scale) - 1,
			width: 3,
			height: 3,
		};
		return (await pixelsIn(page, clip)).some((rgb) => Math.max(...rgb) - Math.min(...rgb) > 60);
	};
	const places = [
		[-2.6, -1],
		[2.275, -0.336],
		[0.063, 2.269],
	] as const;
	expect(await Promise.all(places.map(([x, y]) => colouredAt(x, y)))).toEqual([true, true, true]);
	// Between the three clusters stands no point.
	expect(await colouredAt(0, 0.6)).toBe(false);

	// A legend's cluster is a selection: its rows are listed, and one opens in the player.
	await page.getByRole('button', { name: 'Select cluster #0, 20 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect
		.poll(async () =>
			(await callsOf(page, who))
				.filter((call) => call.path === '/api/atlas/points')
				.map((call) => call.status),
		)
		.toEqual([200, 304]);
	expect(await chunkCalls()).toHaveLength(4);
	// Nor does a write to another table of the dataset: a chunk's address names the map's own alone.
	const wrote = new URLSearchParams({
		sub: who.sub,
		dataset: 'lake~acme$letters',
		table: 'documents',
		version: '4',
	});
	await page.request.post(`${EDGE}/api/viewer/__write?${wrote}`);
	const bar = page.getByRole('region', { name: 'Status', exact: true });
	await bar
		.getByRole('button', { name: /Tables and versions|tables/i })
		.first()
		.click();
	await page.getByRole('button', { name: 'Check for newer versions' }).click();
	await page.keyboard.press('Escape');
	const reopened = page.waitForRequest(
		(req) =>
			new URL(req.url()).pathname.endsWith('/api/atlas/points') && /documents%404/.test(req.url()),
	);
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await reopened;
	await page.reload();
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await expect(readout).toHaveCount(1);
	await expect(readout).toHaveAttribute('data-canvas', 'atlas');
	await expect
		.poll(async () => Number(await readout.getAttribute('data-frames')))
		.toBeGreaterThan(0);
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await atlasAtRest(page);
	const before = Number(await readout.getAttribute('data-frames'));
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 8 });
	await page.mouse.up();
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

test('the atlas draws in the space between its toolbar and its footer, and the page does not scroll', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	const canvas = page.locator('canvas').first();
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message: 'coloured pixels in the middle of the atlas canvas',
		})
		.toBeGreaterThan(100);

	await atlasAtRest(page);
	const map = (await canvas.boundingBox())!;
	const top = (await tools(page, 'Atlas').boundingBox())!;
	const bottom = (await footer(page, 'Atlas').boundingBox())!;
	// Nothing is laid over the map's top or foot: the toolbar ends where the map starts, and the footer starts below
	// where it ends.
	expect(map.y).toBeCloseTo(top.y + top.height, 0);
	expect(map.y + map.height).toBeLessThanOrEqual(bottom.y + 0.5);
	expect(
		await page.evaluate(
			() => document.scrollingElement!.scrollHeight <= document.scrollingElement!.clientHeight,
		),
	).toBe(true);
	// The map's tools are in the toolbar's order, the drag tool in View; its display settings and its gestures are
	// in More, not a line on the map.
	expect(await groupsAsDrawn(page, 'Atlas')).toEqual(['Filters', 'View', 'More']);
	await expect(tools(page, 'Atlas').getByRole('group', { name: 'View' })).toHaveText(
		/Pan[\s\S]*Lasso/,
	);
	await expect(page.getByText(/drag to move/i)).toHaveCount(0);
	await tools(page, 'Atlas').getByRole('button', { name: 'More', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Display' })).toBeVisible();
	await page.getByRole('button', { name: 'Help' }).click();
	await expect(page.getByRole('dialog', { name: 'How to use the map' })).toContainText(
		'Hold Shift and drag round some points to select them; with Lasso on, a drag alone does.',
	);
});

test('a popped-out atlas fits its points to its window, and to the window again once it is resized', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await emulateOpenerWithoutFrames(page);
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(page.getByTestId('atlas-canvas')).toHaveAttribute('data-ready', 'true');

	const popout = await popOut(page, 'Atlas');
	const canvas = popout.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	// How much of the window's map its points span, along the side the fit is bound by.
	const fills = async (): Promise<number> => {
		const { across, down } = await drawnSpanClearOf(popout, canvas, popout.locator('body'));
		return Math.max(across, down);
	};
	await expect
		.poll(fills, { message: 'the share of the window’s map its points span' })
		.toBeGreaterThan(0.8);
	const fitted = await fills();
	// Its toolbar was fitted once the window was styled and the panel shown.
	await toolbarHolds(popout, 'Atlas', [/^More$/]);
	const before = (await canvas.boundingBox())!;

	// The window made larger while the page that opened it renders nothing: the map takes the window's new size, its
	// points are fitted to it again, and its toolbar to its width.
	await whileOpenerRendersNothing(page, async () => {
		await popout.setViewportSize({ width: 1600, height: 1000 });
		await expect
			.poll(
				async () => {
					const box = (await canvas.boundingBox())!;
					return [box.width - before.width, box.height - before.height];
				},
				{ message: 'how much wider and taller the map is, the window 320 by 280 px larger' },
			)
			.toEqual([320, 280]);
		await expect
			.poll(async () => Math.abs((await fills()) - fitted), {
				message: `how far the share of the larger window’s map its points span moved from ${fitted}`,
			})
			.toBeLessThan(0.03);
		await toolbarHolds(popout, 'Atlas', [/^More$/]);
		// Made narrow, the toolbar gives way to the window's width, measured in the window itself: first past where the
		// legend leaves the map's side (the toolbar's contents change), then narrower still, where only its width does.
		await popout.setViewportSize({ width: 640, height: 1000 });
		await toolbarHolds(popout, 'Atlas', [/^More$/]);
		await popout.setViewportSize({ width: 320, height: 1000 });
		await toolbarHolds(popout, 'Atlas', [/^More$/]);
	});
});

test('the atlas, the graph, the time strip and the picture draw at their window’s pixel ratio, and at the new one once the window moves to a screen of another', async ({
	browser,
}) => {
	// A context of the window's own size and ratio, as a person's browser is, so moving the window to another screen
	// changes its ratio (the suite's contexts emulate a viewport at ratio 1, which no screen changes).
	const own = await browser.newContext({
		baseURL: EDGE,
		viewport: null,
		deviceScaleFactor: undefined,
		isMobile: undefined,
	});
	await own.addInitScript(() =>
		Object.assign(globalThis, { __workbenchDeterministicCoverage: true }),
	);
	await signIn(own, person('Ada'));
	const page = await own.newPage();
	// The screens the window was moved to, removed with the context whatever the test's outcome.
	const screens: string[] = [];
	try {
		const size = { width: 1600, height: 1000 };
		screens.push(await moveToScreenOfRatio(page, 1, size));
		const { strip, atlas, graph } = await threeCanvases(page, 'video');
		const stripCanvas = strip.locator('canvas').first();
		const stage = page.getByTestId('image-stage').locator('canvas').first();
		await expect(stage).toBeVisible();
		const region = page.getByRole('region', { name: 'Atlas', exact: true });
		const spans = async () => {
			const { across, down } = await drawnSpanClearOf(page, atlas, region);
			return Math.max(across, down);
		};
		expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);
		await expect.poll(() => backingRatio(atlas)).toBeCloseTo(1, 2);
		await expect.poll(spans).toBeGreaterThan(0.3);
		const before = await spans();
		const cssBefore = (await atlas.boundingBox())!;
		// A point's size is CSS pixels: the dot it draws is as wide on every screen.
		await expect
			.poll(() => dotWidth(page, atlas), { message: 'a dot the atlas draws' })
			.not.toBeNull();
		const dot = (await dotWidth(page, atlas))!;

		// Moved to a monitor of twice the scale: every canvas draws at it, at the same CSS size, and the atlas's points span
		// what they spanned.
		screens.push(await moveToScreenOfRatio(page, 2, size));
		await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(2);
		const canvases = { atlas, graph, 'time strip': stripCanvas, picture: stage };
		for (const [name, canvas] of Object.entries(canvases))
			await expect
				.poll(() => backingRatio(canvas), { message: `the ${name} at 2` })
				.toBeCloseTo(2, 2);
		// The window arrives at its old size in device pixels, half as wide here, and is then given its own again.
		await expect
			.poll(() => atlas.boundingBox(), { message: 'the atlas at the size it had' })
			.toMatchObject({ width: cssBefore.width, height: cssBefore.height });
		await expect
			.poll(async () => Math.abs((await spans()) - before), {
				message: 'how far the share the points span moved',
			})
			.toBeLessThan(0.03);
		await expect
			.poll(async () => Math.abs(((await dotWidth(page, atlas)) ?? 0) - dot), {
				message: `how far a dot's CSS width moved from its ${dot} px at a ratio of 1`,
			})
			.toBeLessThanOrEqual(1);

		// At a scale between whole ones a canvas seldom begins and ends on the screen's own pixels, and the window lays it out
		// on whole ones: it holds exactly those, or the browser stretches it and every line and name in it is soft.
		screens.push(await moveToScreenOfRatio(page, 1.25, size));
		await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(1.25);
		for (const [name, canvas] of Object.entries(canvases)) {
			await expect
				.poll(() => backingRatio(canvas), { message: `the ${name} at 1.25` })
				.toBeCloseTo(1.25, 2);
			await expect
				.poll(() => offTheScreensPixels(canvas), {
					message: `how far off the screen's pixels the ${name} is`,
				})
				.toEqual([0, 0]);
		}
	} finally {
		await removeScreens(page, screens);
		await own.close();
	}
});

test('a popped-out atlas draws at its own window’s pixel ratio, not the page’s', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(page.getByTestId('atlas-canvas')).toHaveAttribute('data-ready', 'true');
	// The page that opens the popout reports twice the ratio its popout window will: their canvases differ.
	await emulatePixelRatio(page, 2);
	const popout = await popOut(page, 'Atlas');
	const canvas = popout.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
	expect(await popout.evaluate(() => window.devicePixelRatio)).toBe(1);
	await expect
		.poll(() => backingRatio(canvas), { message: 'the popped-out atlas at its window’s 1' })
		.toBeCloseTo(1, 2);
	await expect
		.poll(async () => {
			const { across, down } = await drawnSpanClearOf(popout, canvas, popout.locator('body'));
			return Math.max(across, down);
		})
		.toBeGreaterThan(0.8);
});

test('a popped-out graph takes its window’s size when the window is resized', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await emulateOpenerWithoutFrames(page);
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	const docked = page.getByTestId('graph-canvas');
	await expect.poll(() => drawnPixels(page, docked)).toBeGreaterThan(100);

	const popout = await popOut(page, 'Graph');
	const canvas = popout.getByTestId('graph-canvas');
	await expect
		.poll(() => drawnPixels(popout, canvas), {
			message: 'coloured pixels in the middle of the graph canvas, popped out',
		})
		.toBeGreaterThan(100);
	const before = (await canvas.boundingBox())!;

	// The window made larger while the page that opened it renders nothing: the canvas grows with it, and still draws.
	await whileOpenerRendersNothing(page, async () => {
		await popout.setViewportSize({ width: 1600, height: 1000 });
		await expect
			.poll(
				async () => {
					const box = (await canvas.boundingBox())!;
					return [box.width - before.width, box.height - before.height];
				},
				{
					message: 'how much wider and taller the graph canvas is, the window 320 by 280 px larger',
				},
			)
			.toEqual([320, 280]);
		await expect
			.poll(() => drawnPixels(popout, canvas), {
				message: 'coloured pixels in the middle of the graph canvas, its window resized',
			})
			.toBeGreaterThan(100);
	});
});

test('in the dock, a map selection becomes the results, and a search afterwards replaces it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');

	// The panel is narrower than the map's toolbar and legend together, so the legend is a toggle.
	const legend = page.getByRole('button', { name: 'Legend' });
	await expect(legend).toHaveAttribute('aria-pressed', 'false');
	await legend.click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await page.getByRole('button', { name: 'Show as results' }).click();
	const results = page.getByRole('list', { name: 'Search results' }).getByRole('listitem');
	await expect(page.getByText('Atlas: 20 points', { exact: true })).toBeVisible();
	await expect(results).toHaveCount(20);
	await expect(shown(page, 'Results')).toHaveText('20 rows of the atlas selection');

	await page.getByRole('button', { name: 'Clear the atlas selection' }).click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');

	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(results).toHaveCount(3);
	await expect(page.getByText('Atlas selection: 20 points')).toHaveCount(0);
});

test('a selection’s statistics open under the docked atlas, each bar saying its numbers to the pointer, the keyboard and a screen reader, and stand beside its items once maximized, where they are as the reader left them; and what is hidden is selected no more', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await expect(page.getByRole('button', { name: 'Statistics' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Legend' }).click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await page.getByRole('button', { name: 'Statistics' }).click();

	const pane = page.getByRole('region', { name: 'Statistics', exact: true });
	await expect(pane.getByRole('radiogroup')).toHaveCount(0);
	const clusters = pane.getByRole('region', { name: 'Cluster' });
	await expect(clusters.getByRole('listitem').first()).toHaveText(
		/20 selected \(100 %\), 33 % of all points$/,
	);
	// The second cluster's letters last from 50 to 99 s, of 20 to 129 in all.
	const length = pane.getByRole('region', { name: 'Length' });
	await expect(length).toHaveAttribute('aria-busy', 'false');
	const rows = length.getByRole('table').getByRole('row');
	await expect(rows.nth(1)).toHaveText(/^20 to \S+\s*0 selected \(0 %\)\s*\d+ \(\d+ %\)$/);
	const chart = length.getByRole('group');
	const said = /^\S+ to \S+: \d+ selected \((<1|\d+) %\), (<1|\d+) % of all points$/;
	const says = length.getByRole('status').filter({ hasText: 'selected' });
	await chart.focus();
	await page.keyboard.press('End');
	await expect(says).toHaveText(said);
	const atTheEnd = await says.textContent();
	await page.keyboard.press('ArrowLeft');
	await expect(says).not.toHaveText(atTheEnd!);
	const box = (await chart.boundingBox())!;
	await page.mouse.move(box.x + box.width - 3, box.y + 20);
	await expect(says).toHaveText(atTheEnd!);
	await expect(chart.locator('[data-pointed]')).toBeVisible();
	// What it says fits its card.
	expect(await says.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

	await pane.getByRole('button', { name: 'Close Statistics' }).click();
	await expect(pane).toHaveCount(0);
	await page.getByRole('button', { name: 'Maximize Atlas' }).click();
	const selection = page.getByRole('region', { name: 'Selection', exact: true });
	await expect(selection.getByRole('table')).toBeVisible();
	await selection.getByRole('radio', { name: 'Statistics' }).click();
	await expect(selection.getByRole('region', { name: 'Length' })).toBeVisible();

	await page.reload();
	const select = page.getByRole('button', { name: 'Select cluster #1, 20 points' });
	await select.click();
	await expect(selection.getByRole('region', { name: 'Length' })).toBeVisible();
	await selection.getByRole('button', { name: 'Close Selection' }).click();
	await select.click();
	await expect(shown(page, 'Atlas')).toContainText('20 selected');
	await expect(selection).toHaveCount(0);

	// Hidden, the cluster leaves the selection, and a lasso over the whole map passes it by.
	await page.getByRole('button', { name: 'Hide cluster #1' }).click();
	await expect(shown(page, 'Atlas')).not.toContainText('selected');
	await lassoBetween(page, 0.02, 0.98);
	await page.getByRole('button', { name: 'Statistics', exact: true }).click();
	const taken = selection.getByRole('region', { name: 'Cluster' }).getByRole('listitem');
	await expect(taken.filter({ hasText: '#0' })).toHaveText(/[1-9]\d* selected/);
	await expect(taken.filter({ hasText: '#1' })).toHaveCount(0);
});

test('a selection’s statistics follow it while a column is read, wait for a busy viewer, and say what has no value and what was left out', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(503, /\/api\/atlas\/distribution/, 'the test makes the viewer busy');
	await signIn(context, person('Ada'));
	/** What the next read over a selection meets, and what each asked. */
	let next: 'answer' | 'hold' | 'busy' | 'refuse' = 'hold';
	let change: Record<string, unknown> = {};
	const asked: { rowids: number[]; url: string }[] = [];
	let wholeAt: string[] = [];
	let allNull = false;
	const held = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const refusal = (headers: Record<string, string>) => ({
		status: 503,
		headers,
		contentType: 'application/problem+json',
		body: JSON.stringify({ detail: 'The viewer is counting for others.', status: 503 }),
	});
	await page.route(/\/api\/atlas\/distribution/, async (route) => {
		const request = route.request();
		if (request.method() === 'GET') {
			wholeAt = new URL(request.url()).searchParams.getAll('at');
			if (!allNull) return route.continue();
			const whole = await route.fetch();
			const none = { edges: [], counts: [], missing: 60 };
			return route.fulfill({ response: whole, json: { ...(await whole.json()), ...none } });
		}
		asked.push({ rowids: request.postDataJSON().rowids, url: request.url() });
		const [met, changed] = [next, change];
		if (met === 'busy') {
			next = 'answer';
			return route.fulfill(refusal({ 'Retry-After': '1' }));
		}
		if (met === 'refuse') return route.fulfill(refusal({}));
		if (met === 'hold') {
			next = 'answer';
			await held.promise;
		}
		const answer = await route.fetch();
		// A read given up while it was held has nobody to answer.
		await route
			.fulfill({ response: answer, json: { ...(await answer.json()), ...changed } })
			.catch(() => {});
		if (met === 'hold') answered.resolve();
	});
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await lassoBetween(page, 0.02, 0.5);
	await page.getByRole('button', { name: 'Statistics' }).click();
	const length = page.getByRole('region', { name: 'Length' });
	const counted = length.getByRole('table');
	await expect.poll(() => asked.length).toBe(1);

	// Another selection while the first is being counted: the first's answer, come late, is not drawn.
	await lassoBetween(page, 0.5, 0.98);
	await expect(length).toHaveAttribute('aria-busy', 'false');
	const ofSecond = await counted.textContent();
	held.resolve();
	expect(asked).toHaveLength(2);
	expect(new Set(asked[0]!.rowids).isDisjointFrom(new Set(asked[1]!.rowids))).toBe(true);
	// Each is counted at the versions the page reads.
	expect(asked.every(({ url }) => new URL(url).searchParams.has('at'))).toBe(true);
	await answered.promise;
	expect(await counted.textContent()).toBe(ofSecond);

	// A viewer busy for a second is asked again; one that says no time is said, with a way to ask again.
	next = 'busy';
	await lassoBetween(page, 0.02, 0.5);
	await expect.poll(() => asked.length).toBe(4);
	await expect(length).toHaveAttribute('aria-busy', 'false');
	await expect(length.getByRole('alert')).toHaveCount(0);
	next = 'refuse';
	await lassoBetween(page, 0.02, 0.98);
	await expect(length.getByRole('alert')).toContainText('The viewer is counting for others.');
	next = 'answer';
	change = { read: 12, cut: ['rows'], missing: 5, gone: 3 };
	await length.getByRole('button', { name: 'Try again' }).click();
	await expect(length).toContainText(
		`Selection: 12 of ${asked.at(-1)!.rowids.length} were counted. 5 selected have no value. 3 selected are no longer in the table.`,
	);

	// The dataset as it was at a tag: counted at that version, where the column held nothing yet.
	allNull = true;
	change = { edges: [], counts: [], missing: 60 };
	const latest = wholeAt;
	await page.goto('/datasets/lake~acme%24letters?asof=documents%40first-delivery');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	await lassoBetween(page, 0.02, 0.98);
	await expect(length).toContainText('No row has a value here.');
	expect(wholeAt).not.toEqual(latest);

	// A number the documents alone hold is none of the map's points, so it is not asked for.
	await page.goto('/datasets/lake~acme%24reels');
	await expect(shown(page, 'Atlas')).toContainText('32 points');
	await lassoBetween(page, 0.02, 0.98);
	await expect(page.getByRole('region', { name: 'Cluster' })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Chunks' })).toHaveCount(0);
});

test('the graph draws its entities under the CSP, and a node’s panel leads to its neighbours', async ({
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
	await entered(page);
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

test('a maximized graph stays maximized when an entity is picked, beside its detail and the rows mentioning it', async ({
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
	await expect(page).not.toHaveURL(/[?&]q=/);
	// Wide, the detail is beside the graph, which is still drawn.
	await expect
		.poll(() => drawnPixels(page, canvas), {
			message:
				'coloured pixels in the middle of the maximized graph canvas, beside the picked entity',
		})
		.toBeGreaterThan(100);
	await entered(page);
	const graph = (await canvas.boundingBox())!;
	const detail = page.getByRole('complementary', { name: 'The harbour master' });
	expect(graph.x + graph.width).toBeLessThanOrEqual((await detail.boundingBox())!.x + 1);
	await expect(page).toHaveURL(/max=graph/);
	// The rows that mention it are listed once. Closed, they go, and the detail that stays names its passages.
	const passages = detail.getByRole('heading', { name: /^Passages/ });
	await expect(passages).toHaveCount(0);
	const close = page.getByRole('button', { name: 'Close the rows' });
	await close.click();
	await expect(close).toHaveCount(0);
	await expect(passages).toBeVisible();

	// An entity no row mentions says so in its detail: no empty list takes a part of the panel.
	await page.getByRole('combobox', { name: 'Search entities' }).fill('Winter');
	await page.getByRole('option', { name: /^Winter/ }).click();
	await expect(page.getByRole('complementary', { name: 'Winter' })).toContainText('0 mentions');
	await expect(footer(page, 'Graph')).toBeVisible();
	await expect(close).toHaveCount(0);
});

test('a dataset of a source not marked annotatable offers no send: each send control says why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	const why =
		"source 'scans' can be read here but not labeled: whoever runs the workbench may allow labeling it";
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
	const send = footer(page, 'Results').getByRole('button', { name: 'Send 3 items to a project' });
	await expect(send).toHaveAccessibleDescription(why);
	await send.click({ force: true });
	await expect(page.getByTestId('send-to-project')).toHaveCount(0);

	await page.getByRole('button', { name: 'Maximize Atlas' }).click();
	await expect(shown(page, 'Atlas')).toContainText('40 of 60 match');
	await page.getByRole('button', { name: /^Select cluster #0, / }).click();
	await expect(
		footer(page, 'Atlas').getByRole('button', { name: 'Send 20 items to a project' }),
	).toHaveAccessibleDescription(why);
});

test('another dataset’s atlas draws that dataset’s points, read for it', async ({
	page,
	context,
}) => {
	const who = person('Margaret');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	// The letters' points are chunks and the dataset declares no frames: the pictures switch says so and stays off. The
	// docked panel is too narrow for it on the toolbar's line, so it is in More.
	await openMore(page, 'Atlas');
	const pictures = page.getByRole('button', { name: 'Show pictures' });
	await expect(pictures).toHaveAccessibleDescription(
		'This dataset declares no frames for its chunks, and its documents’ thumbnails would show one picture for every chunk.',
	);
	await pictures.click({ force: true });
	await expect(pictures).toHaveAttribute('aria-pressed', 'false');
	await expect(page).not.toHaveURL(/thumbs=1/);
	/** The controls of what tells the map's points apart, wherever the toolbar's line folded them. */
	const colours = page
		.getByRole('combobox', { name: /^Colour by/ })
		.or(page.getByRole('button', { name: 'Legend' }));
	await expect(colours).toHaveCount(2);
	// Escape closes the topmost layer first: the reason's tooltip, where the click's focus opened it, then More.
	const more = page.getByRole('dialog', { name: 'More of Atlas' });
	await expect(async () => {
		await page.keyboard.press('Escape');
		await expect(more).toHaveCount(0, { timeout: 500 });
	}).toPass();

	// Left for the maps and back before the maps' manifest answered: the letters stay, and the maps' late answer starts
	// nothing.
	let answer = () => {};
	const answered = new Promise<void>((done) => (answer = done));
	await page.route(/\/api\/atlas\/points\?dataset=lake%7Eacme%24maps/, async (route) => {
		await answered;
		await route.continue().catch(() => {});
	});
	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=atlas');
	await expect(page.getByText('Loading the map…')).toBeVisible();
	await gotoInPage(page, '/datasets/lake~acme%24letters?panel=atlas');
	await expect(shown(page, 'Atlas')).toContainText('60 points');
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	const mapsChunks = async () =>
		(await callsOf(page, who)).filter(
			(c) => c.path.startsWith('/api/atlas/points/') && /maps/.test(c.query ?? ''),
		);
	expect(await mapsChunks()).toEqual([]);
	await page.unroute(/\/api\/atlas\/points\?dataset=lake%7Eacme%24maps/);

	// Straight from one dataset's atlas to another's, client-side, inside the dataset layout.
	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=atlas');
	await expect(shown(page, 'Atlas')).toContainText('24 points');
	const points = (await callsOf(page, who)).filter((c) => c.path.startsWith('/api/atlas/points'));
	expect(points.at(-1)?.query).toContain('dataset=lake%7Eacme%24maps');
	// The maps' description groups their points by nothing: they are drawn alike, and neither a colouring nor a legend is
	// offered, though the letters' were coloured by their clusters.
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(24);
	await openMore(page, 'Atlas');
	await expect(page.getByRole('button', { name: 'Display' })).toBeVisible();
	await expect(colours).toHaveCount(0);
	await page.keyboard.press('Escape');

	// Their places are metres of a national grid. A point is found where it lies, and opens its item.
	const canvas = page.locator('canvas').first();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await atlasAtRest(page);
	const box = (await canvas.boundingBox())!;
	const { camera } = (await atlasStats(page))!;
	await page.mouse.click(
		box.x + box.width / 2 + (674_000 + 2000 - camera.x) * camera.scale,
		box.y + box.height / 2 + (6_580_000 - camera.y) * camera.scale,
	);
	await expect(page).toHaveURL(/row=[\w-]+&row=200/);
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
		// The far chunk is first answered as one its table no longer lists, at its own table's version and at every one's.
		if (start === '16' && asked.filter((at) => at === '16').length <= 2)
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
	await expect(shown(page, 'Atlas')).toContainText('0 of 32 points');
	await expect.poll(() => asked).toEqual(['0']);

	// Zoomed in on the far group: the near group's chunk, still on its way, is given up, and the far one fetched.
	await atlasAtRest(page);
	const box = (await canvas.boundingBox())!;
	const far = placeOf(box, (await atlasStats(page))!.camera, 40, 0);
	await page.mouse.move(far.x, far.y);
	for (let i = 0; i < 6; i++) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	// The far chunk was gone: the manifest is read again, and the far chunk fetched by what it lists.
	await expect(shown(page, 'Atlas')).toContainText('16 of 32 points');
	expect(asked).toEqual(['0', '16', '16', '16']);
	// A whole space's chunk is the store's to evict once its points are copied out: the store keeps it, and no view holds it.
	const kept = await storeReading(page);
	expect([kept.kinds['atlas-chunk'], kept.heldKinds['atlas-chunk']]).toEqual([1, undefined]);
	expect(failed).toEqual(['0 net::ERR_ABORTED']);
	expect(
		(await callsOf(page, who)).filter((c) => c.path === '/api/atlas/points').length,
	).toBeGreaterThan(1);
	// The far group was the first told: the near one arriving after it takes a colour of its own and leaves it its.
	const legend = page.getByRole('region', { name: 'Legend' });
	const swatch = (cluster: number) =>
		legend
			.getByRole('listitem')
			.filter({ hasText: `#${cluster}` })
			.locator('span')
			.first()
			.evaluate((el) => el.style.background);
	const first = await swatch(1);
	release();
	await page.getByRole('button', { name: 'Fit to view' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('32 points');
	expect(await swatch(1)).toBe(first);
	expect(await swatch(0)).not.toBe(first);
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
	// The footer says the map is drawn from a sample, and of how many points.
	await expect(footer(page, 'Atlas')).toContainText('Drawn from a sample of 32 points');
	// The near chunk holds seven of the sample's points and the far one six: the near one fills in first, and its
	// sixteen points are drawn in place of its seven.
	await expect(shown(page, 'Atlas')).toContainText('22 of 32 points');
	const chunkStarts = async () =>
		(await callsOf(page, who))
			.filter((c) => c.path.startsWith('/api/atlas/points/'))
			.map((c) => new URLSearchParams(c.query ?? '').get('start'));
	expect(await chunkStarts()).toEqual(['0']);

	await atlasAtRest(page);
	let box = (await canvas.boundingBox())!;
	const onScreen: OnScreen = (camera, dx, dy) => placeOf(box, camera, dx, dy);
	const fitted = (await atlasStats(page))!.camera.scale;
	const zoom = async (dataX: number, inwards: boolean) => {
		const at = onScreen((await atlasStats(page))!.camera, dataX, 0);
		await page.mouse.move(at.x, at.y);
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
	await expect(shown(page, 'Atlas')).toContainText('23 of 32 points');
	expect(await chunkStarts()).toEqual(['0', '16']);
	// Back on the near group: its chunk is drawn again from what the page kept, with nothing asked of the viewer.
	await zoom(40, false);
	await zoom(-40, true);
	await expect(shown(page, 'Atlas')).toContainText('22 of 32 points');
	expect(await chunkStarts()).toEqual(['0', '16']);

	// A lasso round the near group, panned to the canvas's middle, selects its sixteen points as drawn,
	// and says they are among a sample of the whole.
	await atlasAtRest(page);
	const from = onScreen((await atlasStats(page))!.camera, -40, 0);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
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
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (const corner of ring.slice(1)) await page.mouse.move(corner.x, corner.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await expect(shown(page, 'Atlas')).toContainText('16 selected of the points drawn');
	await expect(footer(page, 'Atlas')).toContainText('Drawn from a sample of 32 points');
	// Where the view goes does not change what was picked: its chunk is let go of, and the legend and the footer say sixteen.
	const cluster = page.getByRole('region', { name: 'Legend' }).getByRole('listitem');
	const counted = await cluster.allInnerTexts();
	await page.getByRole('button', { name: 'Fit to view' }).click();
	await atlasAtRest(page);
	// Its items opened beside the map, which is narrower for them.
	box = (await canvas.boundingBox())!;
	await zoom(40, true);
	await expect(shown(page, 'Atlas')).toContainText('23 of 32 points');
	await expect(shown(page, 'Atlas')).toContainText('16 selected');
	expect(await cluster.allInnerTexts()).toEqual(counted);
});

/** How many times a canvas's view came to rest and its rest's work was done (`@workbench/gpu/test-hooks`). */
const rests = (page: Page): Promise<number> =>
	page.evaluate(() => (window as unknown as { __workbenchRests: () => number }).__workbenchRests());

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
	await expect(shown(page, 'Atlas')).toContainText('32 points');
	const canvas = page.locator('canvas').first();
	// The two groups lie at the canvas's left and right edges, outside the middle `drawnPixels` reads.
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(32);
	await expect(canvas).toHaveAttribute('data-ready', 'true');

	// The two groups lie at x = -40 and 40: zoomed in on the first, the second is far out of view.
	await atlasAtRest(page);
	const box = (await canvas.boundingBox())!;
	const group = placeOf(box, (await atlasStats(page))!.camera, -40, 0);
	await page.mouse.move(group.x, group.y);
	// Six steps of the wheel (about eleven times the fit), each seen on the camera before the next: a wheel event is
	// dispatched without waiting for the page, and one still on its way when Shift is held below arrives as a sideways
	// scroll, which does not zoom.
	for (let i = 0; i < 6; i++) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	// Brought to the middle, clear of the toolbar and the canvas's edge.
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();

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
	const onScreen: OnScreen = (camera, dx, dy) => placeOf(box, camera, dx, dy);
	await atlasAtRest(page);
	const group = onScreen((await atlasStats(page))!.camera, -40, 0);
	await page.mouse.move(group.x, group.y);
	// One wheel step at a time, each seen on the camera before the next.
	const fitted = (await atlasStats(page))!.camera.scale;
	while ((await atlasStats(page))!.camera.scale < Math.max(4 * fitted, 36)) {
		const before = (await atlasStats(page))!.camera.scale;
		await page.mouse.wheel(0, -400);
		await expect.poll(async () => (await atlasStats(page))?.camera.scale).toBeGreaterThan(before);
	}
	expect((await atlasStats(page))!.camera.scale).toBeLessThan(72);
	await atlasAtRest(page);
	const from = onScreen((await atlasStats(page))!.camera, -40, 0);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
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
	await expect(shown(page, 'Atlas')).toContainText('32 points');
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
	const onScreen = await zoomOnFirstReelGroup(page, canvas);
	expect(await atlasStats(page)).toMatchObject({ thumbPlacement: 'grid', thumbsOffCentre: 0 });

	// Where the pictures are drawn is a display setting, in More.
	await tools(page, 'Atlas').getByRole('button', { name: 'More', exact: true }).click();
	await page.getByRole('button', { name: 'Display' }).click();
	const placement = page.getByRole('group', { name: 'Picture placement' });
	const grid = placement.getByRole('button', { name: 'Grid' });
	const atPoints = placement.getByRole('button', { name: 'At points' });
	await expect(grid).toHaveAttribute('aria-pressed', 'true');
	await atPoints.click();
	await expect(atPoints).toHaveAttribute('aria-pressed', 'true');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(placement).toHaveCount(0);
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
	const card = page.getByText(/^Cluster #\d+$/);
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
	await expect(shown(page, 'Atlas')).toContainText('32 points');
	await expect(page).toHaveURL(/[?&]thumbs=1&at=points(&|$)/);
	await openMore(page, 'Atlas');
	await page.getByRole('button', { name: 'Display' }).click();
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
	await expect(shown(page, 'Atlas')).toContainText('32 points');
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

	// A lasso round the second cell's four points (chunks 2, 3, 6 and 7) selects them, as round their dots.
	const ring = [
		[-39.8, -1.8],
		[-38.2, -1.8],
		[-38.2, -0.2],
		[-39.8, -0.2],
		[-39.8, -1.7],
	].map(([dx, dy]) => onScreen(camera, dx!, dy!));
	await page.mouse.move(ring[0]!.x, ring[0]!.y);
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (const corner of ring.slice(1)) await page.mouse.move(corner.x, corner.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	await expect(shown(page, 'Atlas')).toContainText('4 selected');
	// What the lasso took is what the footer's action sends.
	await expect(
		footer(page, 'Atlas').getByRole('button', { name: 'Send 4 items to a project' }),
	).toBeEnabled();
	await page.mouse.move(0, 0);
	// The first cell's points are dimmed now, and so is its picture; the selected cell's is as it was.
	await expect
		.poll(async () => apart(await pixelAt(page, inA.x, inA.y), before.a))
		.toBeGreaterThan(40);
	expect(apart(await pixelAt(page, inB.x, inB.y), before.b)).toBeLessThan(8);
	// The selection's rows opened under the map, which moved nothing and shows less of it; closed, it shows all again.
	await page.getByRole('button', { name: 'Close Selection' }).click();
	await expect.poll(async () => (await atlasStats(page))!.thumbsDrawn).toBe(drawn);

	// A click on a picture picks its point, as a click on a dot does: the ring marks chunk 2 at (-39.5, -1.5).
	await page.mouse.click(inB.x, inB.y);
	await atlasAtRest(page);
	const map = (await canvas.boundingBox())!;
	const chunk2 = onScreen(camera, -39.5, -1.5);
	await expect
		.poll(async () => {
			const at = (await atlasStats(page))?.marker;
			return at
				? Math.hypot(map.x + at[0] - chunk2.x, map.y + at[1] - chunk2.y)
				: Number.POSITIVE_INFINITY;
		})
		.toBeLessThan(3);

	// Hidden, the group's points draw no picture at all.
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await page.getByRole('button', { name: 'Hide cluster #0 on the map' }).click();
	await expect.poll(async () => (await atlasStats(page))?.thumbsDrawn).toBe(0);
});

/** How far apart two colours are, by the channel they differ in most. */
const apart = (p: number[], q: number[]) => Math.max(...p.map((v, i) => Math.abs(v - (q[i] ?? 0))));

/** Have this person's atlas answer 480 points in twenty clusters (`mock-services.ts`'s `crowded`). */
async function crowd(page: Page, sub: string): Promise<void> {
	const asked = new URLSearchParams({ sub, path: '/api/atlas/points', kind: 'crowded' });
	await page.request.post(`${EDGE}/api/viewer/__fault?${asked}`);
}

test('the atlas writes each cluster’s name on its region, none inside one group, and every one again at the fit', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await crowd(page, who.sub);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toHaveText('480 points');
	const every = Array.from({ length: 20 }, (_, i) => `#${i}`).toSorted();
	const names = async () => (await atlasStats(page))?.names.toSorted();
	await expect.poll(names).toEqual(every);

	// Inside one group its name has gone; the fit brings every name back.
	const zoom = page.getByRole('region', { name: 'Atlas' }).getByRole('toolbar', { name: 'Zoom' });
	const canvas = page.getByTestId('atlas-canvas');
	await atlasAtRest(page);
	const box = (await canvas.boundingBox())!;
	const { camera } = (await atlasStats(page))!;
	await page.mouse.move(
		box.x + box.width / 2 + (6 - camera.x) * camera.scale,
		box.y + box.height / 2 + (3 - camera.y) * camera.scale,
	);
	await page.mouse.wheel(0, -2400);
	await expect.poll(names).toEqual([]);
	await zoom.getByRole('button', { name: 'Fit to view' }).click();
	await expect(zoom.getByTestId('zoom-level')).toHaveText('100%');
	await expect.poll(names).toEqual(every);

	// Farther off than every point in half the view there is nothing more to see.
	await atlasAtRest(page);
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, 9000);
	await expect(zoom.getByTestId('zoom-level')).toHaveText('54%');
	await expect(zoom.getByRole('button', { name: 'Zoom out' })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
});

/** Have the map of `page`'s person answer with the points of two topics, each of three finer ones, and its description say so. */
async function topical(page: Page, context: BrowserContext): Promise<void> {
	const who = person('Grace');
	await signIn(context, who);
	const asked = new URLSearchParams({ sub: who.sub, path: '/api/atlas/points', kind: 'topical' });
	await page.request.post(`${EDGE}/api/viewer/__fault?${asked}`);
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const described = await answer.json();
		const [space] = described.declared.atlas;
		space.channels = [
			{ name: 'year', column: 'year' },
			{ name: 'detail', column: 'detail' },
			{ name: 'subject', column: 'topic' },
		];
		space.topics = ['subject', 'detail', 'year'];
		await route.fulfill({ response: answer, json: described });
	});
}
/** What the map writes of the topic whose name it has no room for. */
const RYE = 'Rye, and what the millers paid for it in a hard winter';
const RYE_CUT = 'Rye, and what the millers paid for…';

test('a map whose description says its topics opens on all but its strays, named and coloured by the broadest; a name goes to its part, where the finer ones are named', async ({
	page,
	context,
}) => {
	await topical(page, context);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toHaveText('720 points');
	const names = async () => (await atlasStats(page))?.names.toSorted();
	await expect.poll(names).toEqual(['Farming', 'Shipping']);
	await expect(
		tools(page, 'Atlas').getByRole('combobox', { name: 'Colour by Subject' }),
	).toBeVisible();

	// It says which points it opened without: the two strays, and not the one that is in view beside the topics.
	await footer(page, 'Atlas').getByRole('button', { name: 'Note' }).focus();
	await expect(
		page.getByText(
			'2 points lie far from the rest, outside the opening view: zoom out to see them.',
		),
	).toBeVisible();

	// Twelve to either side, and not the two strays 400 away: the fit fills the map with the topics.
	await atlasAtRest(page);
	const canvas = page.getByTestId('atlas-canvas');
	const box = (await canvas.boundingBox())!;
	const { camera } = (await atlasStats(page))!;
	expect(32 * camera.scale).toBeGreaterThan(box.width * 0.6);
	/** The mean colour of a patch of the points about `x`, clear of the name over them. */
	const colourAt = async (x: number) => {
		const at = placeOf(box, camera, x, 0);
		const patch = await pixelsIn(page, { x: at.x - 10, y: at.y + 12, width: 20, height: 12 });
		return [0, 1, 2].map((c) => patch.reduce((sum, p) => sum + p[c]!, 0) / patch.length);
	};
	expect(apart(await colourAt(-12), await colourAt(12))).toBeGreaterThan(30);

	// Its name lies at the middle of where its points crowd, and pressing it goes there and selects nothing.
	const farming = placeOf(box, camera, 12, 0);
	await page.mouse.click(farming.x, farming.y);
	await expect.poll(names).toEqual(['Barley', RYE_CUT, 'Wheat']);
	await expect(page.getByRole('status').filter({ hasText: 'Showing Farming' })).toBeAttached();
	await atlasAtRest(page);
	expect((await atlasStats(page))!.camera.x).toBeGreaterThan(camera.x + 8);
	// What came to lie under the pointer is not pointed at until the reader moves it.
	expect((await atlasStats(page))!.hovered).toBeNull();
	// Clear of the name over them.
	const crowd = placeOf(box, (await atlasStats(page))!.camera, 12, 0);
	await page.mouse.move(crowd.x, crowd.y + 16);
	await expect.poll(async () => (await atlasStats(page))!.hovered).not.toBeNull();
	await expect(shown(page, 'Atlas')).toHaveText('720 points');

	// Its row in the legend goes there as well; the points about nothing said lie nowhere to go to, and are selected still.
	const legend = page.getByRole('region', { name: 'Legend' });
	const shipping = legend.getByRole('button', { name: /^Go to Shipping, / });
	await shipping.click();
	await expect.poll(names).toEqual(['Anchors', 'Ropes', 'Sails']);

	// Gone to again, it is said again: a reader is told of what is put into the page, not of what stands there.
	const said = page.getByRole('status').getByText('Showing Shipping');
	const first = await said.elementHandle();
	await shipping.click();
	await expect.poll(() => first!.evaluate((node) => node.isConnected)).toBe(false);
	await expect(said).toBeAttached();
	await expect(legend.getByRole('button', { name: /^Go to / })).toHaveCount(2);

	// A colour each, however many topics there are, and grey for the points of none alone.
	await tools(page, 'Atlas').getByRole('combobox', { name: 'Colour by Subject' }).click();
	await page.getByRole('option', { name: 'Year', exact: true }).click();
	await expect(legend).toContainText('Year · 12');
	const swatches = await legend
		.getByRole('listitem')
		.evaluateAll((rows) => rows.map((row) => row.querySelector('span')!.style.background));
	expect(swatches).toHaveLength(13);
	expect(new Set(swatches).size).toBe(13);

	await legend.getByRole('button', { name: 'Select No topic, 72 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('720 points · 72 selected');
});

test('what is selected stands in front whatever its group, Escape clears it, and a card says a point’s topic and a cut name whole', async ({
	page,
	context,
}) => {
	await topical(page, context);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toHaveText('720 points');
	await atlasAtRest(page);
	await expect(
		page.getByRole('img', { name: 'Map of 720 points, coloured by Subject' }),
	).toBeVisible();
	const canvas = page.getByTestId('atlas-canvas');
	const card = page.getByTestId('atlas-card');
	const hoverAt = async (x: number, y: number) => {
		await atlasAtRest(page);
		const at = placeOf((await canvas.boundingBox())!, (await atlasStats(page))!.camera, x, y);
		await page.mouse.move(at.x, at.y);
	};
	// The stand-in's eleventh point is a rope, and one about nothing said lies beside it, partly under it.
	const rope = [-14.2 + Math.cos(23.99) * 0.753, Math.sin(23.99) * 0.753] as const;
	await hoverAt(...rope);
	await expect(card).toContainText('Shipping');
	await expect(card).not.toContainText('Unclustered');

	// Once those about nothing said are what is selected, theirs is the one on top, and the one pointed at.
	const legend = page.getByRole('region', { name: 'Legend' });
	await legend.getByRole('button', { name: 'Select No topic, 72 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('720 points · 72 selected');
	await expect(page.getByRole('region', { name: 'Selection' })).toBeVisible();
	await hoverAt(...rope);
	await expect(card).toBeVisible();
	await expect(card).not.toContainText('Shipping');
	await legend.getByRole('button', { name: 'Select No topic, 72 points' }).focus();
	await page.keyboard.press('Escape');
	await expect(shown(page, 'Atlas')).toHaveText('720 points');

	// A hidden one is shown again by going to it, which its row says beforehand.
	await legend.getByRole('button', { name: /^Hide Farming/ }).click();
	const go = legend.getByRole('button', { name: /^Show and go to Farming, / });
	await expect(go).toHaveAttribute('title', 'Show and go to Farming');
	await go.click();
	await expect.poll(async () => (await atlasStats(page))!.names).toContain(RYE_CUT);
	await hoverAt(14.2, 0);
	await expect(page.getByTestId('atlas-name')).toHaveText(RYE);
});

test('while its points arrive slowly no group is shown in a colour it does not keep, and a reader who moves the map is left there by the fit they settle', async ({
	page,
	context,
}) => {
	await topical(page, context);
	// Every colour the legend's rows are ever drawn in.
	await page.addInitScript(() => {
		const seen: Record<string, string[]> = {};
		Object.assign(window, { __swatches: seen });
		new MutationObserver(() => {
			for (const row of document.querySelectorAll('[data-map] li')) {
				const name = row.querySelector('.truncate')?.textContent ?? '';
				const colour = row.querySelector('span')!.style.background;
				if (!seen[name]?.includes(colour)) (seen[name] ??= []).push(colour);
			}
		}).observe(document, { subtree: true, childList: true, attributes: true });
	});
	const chunk = /\/api\/viewer\/api\/atlas\/points\/[0-9a-f]{32}\?/;
	// The first chunk alone holds more of Farming than of Shipping; the rest, held back, turn that round.
	let [most, release] = [() => {}, () => {}];
	const first = new Promise<void>((done) => (most = done));
	const held = new Promise<void>((done) => (release = done));
	await page.route(chunk, async (route) => {
		const start = new URL(route.request().url()).searchParams.get('start');
		if (start !== '0') await (start === '704' ? held : first);
		await route.continue().catch(() => {});
	});
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toContainText('16 of 720 points');
	const legend = page.getByRole('region', { name: 'Legend' });
	await expect(legend).toContainText('Subject');
	expect(await legend.getByRole('listitem').count()).toBe(0);
	most();
	await expect(shown(page, 'Atlas')).toContainText('704 of 720 points');
	await atlasAtRest(page);
	const box = (await page.getByTestId('atlas-canvas').boundingBox())!;
	const opened = (await atlasStats(page))!.camera;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 4 });
	await page.mouse.up();
	await atlasAtRest(page);
	const moved = (await atlasStats(page))!.camera;
	expect(moved.x).not.toBeCloseTo(opened.x, 0);
	release();
	await expect(shown(page, 'Atlas')).toHaveText('720 points');
	await atlasAtRest(page);
	expect((await atlasStats(page))!.camera).toEqual(moved);
	await expect(legend.getByRole('listitem')).toHaveCount(3);
	const swatches = await page.evaluate(
		() => (window as unknown as { __swatches: Record<string, string[]> }).__swatches,
	);
	expect(Object.keys(swatches).toSorted()).toEqual(['Farming', 'No topic', 'Shipping']);
	for (const colours of Object.values(swatches)) expect(colours).toHaveLength(1);
	// Its own Fit goes to what the points settled: all but the strays.
	await page.getByRole('button', { name: 'Fit to view' }).click();
	await expect
		.poll(async () => (await atlasStats(page))!.camera.scale)
		.toBeGreaterThan(moved.scale * 5);
});

test('a drag moves the map and with Shift selects, the other way round once Lasso is on, and a narrow map keeps its legend closed until it is asked for', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await crowd(page, who.sub);
	await page.goto('/datasets/lake~acme%24letters?panels=results,atlas');
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const legend = page.getByRole('region', { name: 'Legend' });
	const points = shown(page, 'Atlas');
	const drag = async (shift: boolean) => {
		await atlasAtRest(page);
		const box = (await canvas.boundingBox())!;
		const from = (await atlasStats(page))!.camera;
		if (shift) await page.keyboard.down('Shift');
		await page.mouse.move(box.x + 60, box.y + 60);
		await page.mouse.down();
		for (const [x, y] of [
			[box.width - 60, 60],
			[box.width - 60, box.height - 60],
			[60, box.height - 60],
		] as const)
			await page.mouse.move(box.x + x, box.y + y, { steps: 4 });
		await page.mouse.up();
		if (shift) await page.keyboard.up('Shift');
		const to = (await atlasStats(page))!.camera;
		return Math.hypot(to.x - from.x, to.y - from.y) * to.scale > 100;
	};
	await expect(points).toHaveText('480 points');
	await expect(legend).toHaveCount(0);
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await expect(legend).toBeVisible();
	// The choice is the reader's, wherever the dock draws the map next.
	await page.getByRole('button', { name: 'Maximize Atlas' }).click();
	await page.getByRole('button', { name: 'Restore', exact: true }).click();
	await expect(legend).toBeVisible();
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await expect(legend).toHaveCount(0);

	// The cursor says what a drag would do as Shift goes down, the pointer resting.
	await atlasAtRest(page);
	const corner = (await canvas.boundingBox())!;
	await page.mouse.move(corner.x + 20, corner.y + corner.height - 20);
	await expect(canvas).toHaveCSS('cursor', 'grab');
	await page.keyboard.down('Shift');
	await expect(canvas).toHaveCSS('cursor', 'crosshair');
	await page.keyboard.up('Shift');
	await expect(canvas).toHaveCSS('cursor', 'grab');

	expect(await drag(true)).toBe(false);
	await expect(points).toContainText('selected');
	await page.getByRole('button', { name: 'Clear the selection' }).click();
	await expect(points).toHaveText('480 points');
	expect(await drag(false)).toBe(true);
	await expect(points).toHaveText('480 points');
	await page.getByRole('button', { name: 'Fit to view' }).click();

	await tools(page, 'Atlas').getByRole('button', { name: 'Lasso' }).click();
	expect(await drag(true)).toBe(true);
	await expect(points).toHaveText('480 points');
	await page.getByRole('button', { name: 'Fit to view' }).click();
	expect(await drag(false)).toBe(false);
	await expect(points).toContainText('selected');
});

test('a legend of many clusters is looked through by name, and the one found selects its points', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await crowd(page, who.sub);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	const legend = page.getByRole('region', { name: 'Legend' });
	await expect(legend.getByRole('listitem')).toHaveCount(20);
	await legend.getByRole('searchbox', { name: 'Find in the legend' }).fill('#17');
	await expect(legend.getByRole('listitem')).toHaveCount(1);
	await legend.getByRole('button', { name: 'Select cluster #17, 24 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('480 points · 24 selected');
});

test('a maximized atlas fills its panel until a point or a selection opens a pane beside or under it, which closes again, and the reader’s own camera stays', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	// The camera is read once the map stands still: its panel may take its last height after the first frame.
	await atlasAtRest(page);
	const atlas = page.getByRole('region', { name: 'Atlas', exact: true }).first();
	const size = async () => {
		const box = (await canvas.boundingBox())!;
		return { width: Math.round(box.width), height: Math.round(box.height) };
	};
	const full = await size();
	const fitted = (await atlasStats(page))!.camera;
	expect(full.width).toBeGreaterThan((await atlas.boundingBox())!.width - 4);
	for (const pane of ['Player', 'Selection'])
		await expect(page.getByRole('region', { name: pane })).toHaveCount(0);

	// A cluster picked lists its rows under the map, which goes to its new fit.
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	const selection = page.getByRole('region', { name: 'Selection' });
	await expect(selection.getByRole('row')).not.toHaveCount(0);
	await expect.poll(async () => (await size()).height).toBeLessThan(full.height - 100);
	await expect(atlas.getByTestId('zoom-level').first()).toHaveText('100%');
	await selection.getByRole('button', { name: 'Close Selection' }).click();
	await expect.poll(size).toEqual(full);
	await atlas.getByRole('button', { name: 'List rows' }).click();
	await expect(selection).toBeVisible();
	await selection.getByRole('button', { name: 'Close Selection' }).click();
	await expect.poll(size).toEqual(full);

	// Zoomed in by the reader, on a point of the cluster at the right (the stand-in's eleventh): a point picked there plays beside the map, whose zoom stays,
	// and the point is not left under the pane.
	const box = (await canvas.boundingBox())!;
	// The map has eased back to the fit it opened at.
	await expect.poll(async () => (await atlasStats(page))!.camera).toEqual(fitted);
	const at = fitted;
	const right = {
		x: box.x + box.width / 2 + (3.166 - at.x) * at.scale,
		y: box.y + box.height / 2 + (-1.364 - at.y) * at.scale,
	};
	await page.mouse.move(right.x, right.y);
	await page.mouse.wheel(0, -900);
	await expect
		.poll(async () => (await atlasStats(page))!.camera.scale)
		.toBeGreaterThan(at.scale * 2);
	const { scale } = (await atlasStats(page))!.camera;
	await expect
		.poll(
			async () => {
				await page.mouse.move(right.x, right.y);
				return (await atlasStats(page))!.hovered;
			},
			{ message: 'a point under the pointer' },
		)
		.not.toBeNull();
	await page.mouse.click(right.x, right.y);
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player).toBeVisible();
	await expect.poll(async () => (await size()).width).toBeLessThan(full.width - 100);
	expect((await atlasStats(page))!.camera.scale).toBeCloseTo(scale, 6);
	const { width } = await size();
	await expect
		.poll(async () => (await atlasStats(page))!.marker?.[0] ?? Number.POSITIVE_INFINITY)
		.toBeLessThan(width);
	await player.getByRole('button', { name: 'Close Player' }).click();
	await expect.poll(size).toEqual(full);
	expect((await atlasStats(page))!.camera.scale).toBeCloseTo(scale, 6);
});

test('an item opened from the rows listed under a maximized atlas is open in its place once the atlas is docked again, and in the address', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	const selection = page.getByRole('region', { name: 'Selection' });
	await selection.getByRole('row', { name: /The harbour master counted twelve/ }).click();
	await expect(page.getByRole('region', { name: 'Player' })).toBeVisible();
	await page.getByRole('button', { name: 'Restore' }).click();
	await expect(page.locator('[data-dock-panel="player"]').getByTestId('viewer')).toBeVisible();
	await expect(page).toHaveURL(/[?&]row=/);
});

test('a point that cannot be opened, and a selection whose rows cannot be read, say why over the map and come when they are asked for again', async ({
	consoleGuard,
	page,
	context,
}) => {
	const rowsOf = /\/api\/viewer\/api\/atlas\/chunks(\?|$)/;
	consoleGuard.allowRefusal(503, rowsOf, 'the test has the rows of the map’s points not be read');
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	let refused = true;
	await page.route(rowsOf, (route) =>
		refused
			? route.fulfill({ status: 503, json: { detail: 'the lakehouse did not answer' } })
			: route.fallback(),
	);
	const map = page.locator('[data-map]');
	const said = map.getByRole('alert');
	const again = map.getByRole('button', { name: 'Try again' });

	// The stand-in's eleventh point, alone at the right.
	await atlasAtRest(page);
	const { camera } = (await atlasStats(page))!;
	const box = (await canvas.boundingBox())!;
	await page.mouse.click(
		box.x + box.width / 2 + (3.166 - camera.x) * camera.scale,
		box.y + box.height / 2 + (-1.364 - camera.y) * camera.scale,
	);
	await expect(said).toHaveText('The item could not be opened. the lakehouse did not answer');
	// It is ringed meanwhile, so what the words are of is seen.
	await expect.poll(async () => (await atlasStats(page))!.marker).not.toBeNull();
	await expect(page.getByRole('region', { name: 'Player' })).toHaveCount(0);
	refused = false;
	await again.click();
	await expect(page.getByRole('region', { name: 'Player' })).toBeVisible();
	await expect(said).toHaveCount(0);

	refused = true;
	// Closed beside an item, where the map is narrow.
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await expect(said).toHaveText(
		'The rows of the selection could not be read. the lakehouse did not answer',
	);
	const selection = page.getByRole('region', { name: 'Selection' });
	await expect(selection).toHaveCount(0);
	const send = footer(page, 'Atlas').getByRole('button', { name: /^Send/ });
	await expect(send).toHaveAttribute('aria-disabled', 'true');
	await expect(send).toHaveAccessibleDescription(/could not be read/);
	refused = false;
	await again.click();
	await expect(
		selection.getByRole('row', { name: /The harbour master counted twelve/ }),
	).toBeVisible();
	await expect(said).toHaveCount(0);
});

test('a map described by another table than its own is drawn at the versions the page reads, whatever that table says since', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/atlas\/points\/[0-9a-f]{32}/,
		'the viewer finds no chunk of a map described anew, asked at its own table’s version alone',
	);
	await signIn(context, person('Grace'));
	await page.route('**/api/viewer/api/atlas/points/*', (route) =>
		new URL(route.request().url()).searchParams.getAll('at').length > 1
			? route.fallback()
			: route.fulfill({ status: 404, json: { detail: 'find its chunks again' } }),
	);
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await atlasAtRest(page);
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
	await expect(page.getByRole('region', { name: 'Atlas' }).getByRole('alert')).toHaveCount(0);
});

test('an atlas on its way to the item a link opened goes on to it when its panel changes size meanwhile', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.clock.install();
	let release = () => {};
	const held = new Promise<void>((done) => (release = done));
	await page.route('**/api/atlas/points/**', async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(
		'/datasets/lake~acme%24letters?panel=results&panel=atlas&row=letter-001&row=1&t=3',
	);
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect(page.getByRole('region', { name: 'Player' })).toBeVisible();
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(0);
	const { camera: fitted } = (await atlasStats(page))!;

	// The item's point arrives with the page's clock stopped, which then runs until the map has left for it.
	await page.clock.pauseAt(Date.now() + 1000);
	release();
	const gone = async () => {
		const { x, y } = (await atlasStats(page))!.camera;
		return Math.hypot(x - fitted.x, y - fitted.y) * fitted.scale;
	};
	await expect(async () => {
		await page.clock.runFor(20);
		expect(await gone()).toBeGreaterThan(5);
	}).toPass();
	const { width } = (await canvas.boundingBox())!;
	await page.setViewportSize({ width: 1000, height: 720 });
	await expect.poll(async () => (await canvas.boundingBox())!.width).toBeLessThan(width - 32);
	await page.clock.resume();
	await expect
		.poll(async () => {
			const [box, { marker }] = [(await canvas.boundingBox())!, (await atlasStats(page))!];
			if (!marker) return Infinity;
			return Math.hypot(marker[0] - box.width / 2, marker[1] - box.height / 2);
		})
		.toBeLessThan(1.5);
});

test('the atlas of a plain table writes no name behind its legend, and a point’s card stays on the map', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/archive~field%24survey?av=embedding&ac=site&al=note&max=atlas');
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const names = async () => (await atlasStats(page))?.names;
	await expect.poll(names).toContain('Uppsala');
	await atlasAtRest(page);
	const map = (await canvas.boundingBox())!;
	/** Drag the map until the row of Uppsala, alone in its place, is drawn at (x, y) on the page. */
	const bring = async (x: number, y: number): Promise<void> => {
		const uppsala = async () => {
			const { camera } = (await atlasStats(page))!;
			return [
				map.x + map.width / 2 + (0.9 - camera.x) * camera.scale,
				map.y + map.height / 2 + (0.2 - camera.y) * camera.scale,
			] as const;
		};
		const [left, top] = await uppsala();
		// From a corner the legend does not lie over.
		const [acrossFrom, downFrom] = [map.x + 40, map.y + map.height - 40];
		await page.mouse.move(acrossFrom, downFrom);
		await page.mouse.down();
		await page.mouse.move(acrossFrom + x - left, downFrom + y - top, { steps: 6 });
		await page.mouse.up();
		await expect
			.poll(async () => {
				const [left, top] = await uppsala();
				return Math.hypot(left - x, top - y);
			})
			.toBeLessThan(2);
	};

	const legend = (await page.getByRole('region', { name: 'Legend' }).boundingBox())!;
	await bring(legend.x + legend.width / 2, legend.y + legend.height / 2);
	await expect.poll(names).not.toContain('Uppsala');

	await bring(map.x + map.width - 30, map.y + map.height - 80);
	await expect.poll(names).toContain('Uppsala');
	await page.mouse.move(map.x + map.width - 31, map.y + map.height - 80);
	const card = page.getByTestId('atlas-card');
	await expect(card).toContainText('letters from the governor');
	const on = (await card.boundingBox())!;
	expect(on.x + on.width).toBeLessThanOrEqual(map.x + map.width);
	expect(on.y + on.height).toBeLessThanOrEqual(map.y + map.height);
});

test('while the items like one are listed the atlas rings them, joins them to it and dims every other point, and is as it was once the tab is left', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=0&panel=atlas&panel=row');
	const canvas = page.getByTestId('atlas-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
	expect((await atlasStats(page))!.near).toEqual([]);
	/** The map as drawn, once its frames have settled. */
	const picture = async (): Promise<string> => {
		await animationFrames(page, 3);
		return (await canvas.screenshot()).toString('base64');
	};
	const before = await picture();

	await page.getByRole('tab', { name: /^Similar/ }).click();
	await expect.poll(async () => (await atlasStats(page))!.near.length).toBe(2);
	expect((await atlasStats(page))!.spokes).toBe(2);
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 2 of 2 similar items lit');
	expect(await picture()).not.toBe(before);

	await page.getByRole('tab', { name: /^Row/ }).click();
	await expect.poll(async () => (await atlasStats(page))!.near.length).toBe(0);
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect.poll(picture).toBe(before);
});

test('a map of a few points draws them large', async ({ page, context }) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?max=atlas');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect.poll(async () => (await atlasStats(page))?.pointsDrawn).toBe(60);
	expect((await atlasStats(page))!.pointSize).toBeGreaterThanOrEqual(8);
});

test('the graph writes its entities’ names, draws their icons and an arrow a relationship, and names the relationships once zoomed in', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await expect
		.poll(async () => (await graphDrawn(page))?.names.toSorted())
		.toEqual(['Soundings', 'The fleet', 'The harbour', 'The harbour master', 'The harvest']);
	// The one entity that relates to nothing is a small mark, with no icon and no name of its own.
	expect(await graphDrawn(page)).toMatchObject({ icons: 5, arrows: 4, relations: [] });

	const zoom = page.getByRole('toolbar', { name: 'Zoom' });
	await zoom.getByRole('button', { name: 'Zoom in' }).click();
	await expect(zoom.getByTestId('zoom-level')).toHaveText('150%');
	await zoom.getByRole('button', { name: 'Zoom in' }).click();
	// The fourth, to the harvest, runs out of view at the top.
	await expect
		.poll(async () => (await graphDrawn(page))?.relations.toSorted())
		.toEqual(['came into', 'taken along', 'works at']);
	await zoom.getByRole('button', { name: 'Fit to view' }).click();
	await expect.poll(async () => (await graphDrawn(page))?.relations).toEqual([]);
	await expect(zoom.getByTestId('zoom-level')).toHaveText('100%');
});

test('pointing at an entity lights its neighbours and dims the rest, and a selected one is named with its neighbours', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	const canvas = page.getByTestId('graph-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect.poll(async () => (await graphDrawn(page))?.nodes).toBe(6);
	await entered(page);
	const box = (await canvas.boundingBox())!;
	// The fleet, the fourth entity, relates to the harbour alone.
	const [x, y] = (await graphDrawn(page))!.places[3]!;
	await page.mouse.move(box.x + x, box.y + y);
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(4);
	expect(await graphDrawn(page)).toMatchObject({
		lit: 1,
		names: ['The fleet', 'The harbour'],
		relations: ['came into'],
	});

	await page.mouse.click(box.x + x, box.y + y);
	await expect(page.getByRole('complementary', { name: 'The fleet' })).toBeVisible();
	await page.mouse.move(box.x + 2, box.y + 2);
	// Selected where it is: nothing is laid out again, and its own name comes first, its neighbour's drawn too.
	await expect
		.poll(async () => {
			const drawn = await graphDrawn(page);
			return (
				drawn && {
					nodes: drawn.nodes,
					dimmed: drawn.dimmed,
					first: drawn.names[0],
					neighbour: drawn.names.includes('The harbour'),
				}
			);
		})
		.toEqual({ nodes: 6, dimmed: 0, first: 'The fleet', neighbour: true });
});

test('the graph’s legend counts the types it draws, and pressing one shows it alone until it is pressed again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	const legend = page.getByRole('group', { name: 'Types shown' });
	await expect(legend.getByRole('button')).toHaveText([
		/^\s*Event\s*2$/,
		/^\s*Concept\s*1$/,
		/^\s*Place\s*1$/,
		/^\s*Organisation\s*1$/,
		/^\s*Person\s*1$/,
	]);
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(0);

	const events = legend.getByRole('button', { name: 'Show only Event, 2' });
	await events.click();
	await expect(events).toHaveAttribute('aria-pressed', 'true');
	await page.mouse.move(0, 0);
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(4);
	expect((await graphDrawn(page))!.names).toEqual(['The harvest']);
	await events.click();
	await expect(events).toHaveAttribute('aria-pressed', 'false');
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(0);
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
	const label = page.getByRole('button', { name: /^Show and go to cluster #0, / }).getByText('#0');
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

test('the graph clears to its panel’s ground, and to the new one when another theme of the same mode is picked', async ({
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
	/** The panel's ground, `--card`, as the browser paints it. */
	const ground = (): Promise<number[]> =>
		page.evaluate(() => {
			const context = document.createElement('canvas').getContext('2d')!;
			context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--card');
			context.fillRect(0, 0, 1, 1);
			return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
		});
	const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= 3);
	expect(Math.min(...(await corner()))).toBeGreaterThan(230);
	expect(near(await corner(), await ground())).toBe(true);

	// Paper is light too: no light/dark swap, only the theme. The canvas follows it.
	const before = await corner();
	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitemradio', { name: 'Paper' }).click();
	await page.keyboard.press('Escape');
	const paper = await ground();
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	// Closed beside an item, where the map is narrow.
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await page.getByRole('button', { name: 'Select cluster #0, 20 points' }).click();
	await expect(shown(page, 'Atlas')).toContainText('20 selected');
	// The send is the Atlas panel's footer action, and says how many it sends.
	const send = footer(page, 'Atlas').getByRole('button', { name: 'Send 20 items to a project' });
	await send.click();
	const dialog = page.getByTestId('send-to-project');
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	expect(new URL(page.url()).searchParams.getAll('row')).toEqual(['letter-001', '0']);
	await send.click();
	await expect(dialog.getByTestId('send-project')).toHaveAccessibleName('Project Letters (acme)');
	const posted = page.waitForRequest((req) =>
		req.url().endsWith('/api/annotator/projects/letters/items'),
	);

	await dialog.getByRole('button', { name: 'Send 20 items', exact: true }).click();

	const items = (
		(await posted).postDataJSON() as { items: { source: { where: string; keys: string[] } }[] }
	).items;
	expect(items).toHaveLength(20);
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
 *  nearest element around it that has one (the suite's hook, `@workbench/gpu/test-hooks`). */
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

	// The views' group is the second, before the inspector's: closing the atlas brings the tree in front of it, and its
	// panel picker opens the atlas there again, set up afresh on the device the page has.
	for (let i = 0; i < 50; i++) {
		await page.getByRole('button', { name: 'Close Atlas' }).click();
		await expect(atlas).toHaveCount(0);
		await page.getByRole('button', { name: 'Open a panel' }).nth(1).click();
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
	// to the dock, where it draws again. Playwright never answers a popup's own stylesheets while a route is set.
	await page.unrouteAll();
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
	// `destroy()`. Every canvas configured on the app's newest device and drawn on it is noted. The first ask for an
	// adapter after a loss finds none, as Chromium answers while its graphics process starts again; while `refuse` is
	// set every ask does, as when the GPU does not come back.
	await page.addInitScript(() => {
		const devices: GPUDevice[] = [];
		const drew = new Set<HTMLCanvasElement | OffscreenCanvas>();
		const hook = {
			devices,
			drew,
			lose: () => {
				hook.justLost = true;
				devices.at(-1)?.destroy();
			},
			justLost: false,
			refuse: false,
		};
		(window as unknown as { __gpu: typeof hook }).__gpu = hook;
		const gpu = navigator.gpu;
		const requestAdapter = gpu.requestAdapter.bind(gpu);
		gpu.requestAdapter = (options) => {
			const none = hook.refuse || hook.justLost;
			hook.justLost = false;
			return none ? Promise.resolve(null) : requestAdapter(options);
		};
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
	// picture no longer says it has none. The focus one of the atlas's zoom controls had goes to its Try again and back.
	const map = page.locator('[data-map]').filter({ has: page.getByTestId('atlas-canvas') });
	await map.getByRole('button', { name: 'Zoom in' }).focus();
	await page.evaluate(() => {
		const hook = (window as unknown as { __gpu: { lose: () => void; refuse: boolean } }).__gpu;
		hook.refuse = true;
		hook.lose();
	});
	const retries = page.getByRole('button', { name: 'Try again' });
	await expect(retries).toHaveCount(4);
	await expect(page.getByRole('region', { name: 'Atlas' })).toContainText(
		'The graphics stopped and did not come back.',
	);
	await expect(page.getByText(/not available in this browser/)).toHaveCount(0);
	await expect(page.getByRole('region', { name: 'Player' })).toContainText(
		"The video's frames are drawn with WebGPU. Its sound and transcript work without it.",
	);
	await page.evaluate(() => {
		(window as unknown as { __gpu: { refuse: boolean } }).__gpu.refuse = false;
	});
	const refusedPicture = page.getByTestId('image-stage-refused');
	await expect(refusedPicture.getByRole('button', { name: 'Try again' })).toHaveCount(1);
	await expect(map.getByRole('button', { name: 'Try again' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(map.getByRole('button', { name: 'Zoom out' })).toBeFocused();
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
	await expect(shown(page, 'Atlas')).toContainText('60 points');
	// The app builds every render pipeline it has on its device and answers for every shader in its registry
	// (`@workbench/gpu/test-hooks`): the list is the app's, so a shader added anywhere is compiled here.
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

/** The bound on a toolbar of `lines` lines: a line is one row of the design system's small controls and its padding. */
const lineBound = (lines: number): number => 42 * lines;

/** Every footer box apart from every other, the count shown, and the action inside its panel. */
async function footerHolds(page: Page, panel: string): Promise<void> {
	const boxes = await footerBoxes(page, panel);
	for (const [i, a] of boxes.entries())
		for (const b of boxes.slice(i + 1))
			expect(overlap(a, b), `${panel}'s footer: “${a.text}” over “${b.text}”`).toBe(false);
	const count = (await shown(page, panel).boundingBox())!;
	expect(count.width, `${panel}'s count is drawn`).toBeGreaterThan(24);
	const region = (await page.getByRole('region', { name: panel, exact: true }).boundingBox())!;
	for (const box of boxes)
		expect(box.x + box.width).toBeLessThanOrEqual(region.x + region.width + 0.5);
}

for (const [width, height] of [
	[1600, 1000],
	[1280, 800],
] as const) {
	test(`at ${width}×${height}, in the default layout, a lassoed selection, a chip and the grid keep each footer apart and each toolbar on its line`, async ({
		page,
		context,
	}) => {
		await page.setViewportSize({ width, height });
		await signIn(context, person('Ada'));
		await page.goto('/datasets/lake~acme%24letters?project=letters');
		await expect(shown(page, 'Atlas')).toHaveText('60 points');
		// Where the panel is too narrow to hold the legend beside the points, it is behind its toggle.
		await expect(tools(page, 'Atlas').getByRole('group', { name: 'View' })).toBeVisible();
		const legend = tools(page, 'Atlas').getByRole('button', { name: 'Legend' });
		if (await legend.isVisible()) await legend.click();
		await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
		await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
		await footerHolds(page, 'Atlas');
		// The selection is a chip in the Atlas's filters, beside what acts on it.
		await expect(tools(page, 'Atlas').getByRole('group', { name: 'Filters' })).toContainText(
			'20 selected',
		);
		await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
		await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
		await expect(shown(page, 'Results')).toHaveText('3 results in 2 documents');
		await footerHolds(page, 'Results');
		await tools(page, 'Results').getByRole('button', { name: 'Grid' }).click();
		for (const [panel, lines] of [
			['Results', 2],
			['Atlas', 1],
		] as const)
			expect(
				(await tools(page, panel).boundingBox())!.height,
				`${panel}'s toolbar`,
			).toBeLessThanOrEqual(lineBound(lines));
		await page.getByRole('tab', { name: /^Graph/ }).click();
		expect((await tools(page, 'Graph').boundingBox())!.height).toBeLessThanOrEqual(lineBound(1));
		await page.getByRole('tab', { name: /^Tree/ }).click();
		await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
		await page.getByRole('button', { name: /^Letters — 3 rows/ }).focus();
		await page.keyboard.press('Enter');
		await expect(tools(page, 'Tree').getByRole('group', { name: 'Filters' })).toContainText(
			'Letters',
		);
		expect((await tools(page, 'Tree').boundingBox())!.height).toBeLessThanOrEqual(lineBound(1));
		await footerHolds(page, 'Tree');
		// The groups are drawn in the one order; the tree's layouts fold into More where its line has no room for them.
		expect(await groupsAsDrawn(page, 'Results')).toEqual(['Search', 'Filters', 'View', 'More']);
		const tree = await groupsAsDrawn(page, 'Tree');
		expect(tree).toEqual(
			['Scope', 'Filters', 'View', 'More'].filter(
				(group) => group !== 'View' || tree.includes('View'),
			),
		);
	});
}

/** Whether `el` shows the whole of its text, cut by no ellipsis. */
const whole = (el: Locator): Promise<boolean> =>
	el.evaluate((node) => node.scrollWidth <= node.clientWidth + 1);

/** Every toolbar box apart from every other and inside its panel, and `kept` among them, once the toolbar has given
 *  way to the panel's width. */
async function toolbarHolds(page: Page, panel: string, kept: RegExp[]): Promise<void> {
	await expect(() => toolbarFits(page, panel, kept)).toPass({ timeout: 10_000 });
}

async function toolbarFits(page: Page, panel: string, kept: RegExp[]): Promise<void> {
	const boxes = await toolbarBoxes(page, panel);
	for (const [i, a] of boxes.entries())
		for (const b of boxes.slice(i + 1))
			expect(overlap(a, b), `${panel}'s toolbar: “${a.text}” over “${b.text}”`).toBe(false);
	const region = (await page.getByRole('region', { name: panel, exact: true }).boundingBox())!;
	for (const box of boxes) {
		expect(box.x, `${panel}'s “${box.text}” inside it`).toBeGreaterThanOrEqual(region.x - 0.5);
		expect(box.x + box.width, `${panel}'s “${box.text}” inside it`).toBeLessThanOrEqual(
			region.x + region.width + 0.5,
		);
	}
	for (const want of kept)
		expect(
			boxes.some((b) => want.test(b.text) && b.width > 16),
			`${panel} keeps ${want}`,
		).toBe(true);
}

for (const [width, height] of [
	[1600, 1000],
	[1280, 800],
] as const) {
	test(`at ${width}×${height}, in the default layout, the views keep their words and the tree's level is whole`, async ({
		page,
		context,
	}) => {
		await page.setViewportSize({ width, height });
		await signIn(context, person('Ada'));
		await page.goto('/datasets/lake~acme%24letters?project=letters');
		await expect(shown(page, 'Atlas')).toHaveText('60 points');
		await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
		await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
		await expect(shown(page, 'Results')).toHaveText('3 results in 2 documents');
		// Where there is room, a view's controls are their words, and the atlas's colour stays on the line, worded where
		// the window gives it the room (a third of 1,280 pixels does not).
		await expect(tools(page, 'Results').getByRole('button', { name: 'Grid' })).toHaveText(
			/^grid$/i,
			{
				useInnerText: true,
			},
		);
		if (width === 1600)
			await expect(
				tools(page, 'Atlas').getByText('Colour by', { exact: true }).first(),
			).toBeVisible();
		await expect(tools(page, 'Atlas').getByRole('combobox', { name: /^Colour by/ })).toBeVisible();
		await page.getByRole('tab', { name: /^Tree/ }).click();
		await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
		await page.getByRole('button', { name: /^Letters — 3 rows/ }).focus();
		await page.keyboard.press('Enter');
		await expect(tools(page, 'Tree').getByRole('group', { name: 'Filters' })).toContainText(
			'Letters',
		);
		// The level shown is whole, and with a topic chosen its chip says what Show results would.
		const level = tools(page, 'Tree')
			.getByRole('navigation', { name: 'Where in the tree' })
			.getByText('Collections', { exact: true });
		await expect(level).toBeVisible();
		expect(await whole(level)).toBe(true);
		await expect(tools(page, 'Tree').getByRole('button', { name: 'Show results' })).toHaveCount(0);
	});
}

test('what a filter and a search find is lit on the whole map and counted, the rest dimmed or not drawn, whichever panel asks and in the link', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	const filters = tools(page, 'Atlas').getByRole('group', { name: 'Filters' });
	const only = tools(page, 'Atlas').getByRole('button', { name: 'Only the matches' });
	await expect(only).toHaveCount(0);

	// Asked on the map, and listed by the results: every point that matches is lit, not the rows listed alone.
	const from140 = async (): Promise<void> => {
		await filters.getByRole('button', { name: 'Filters' }).click();
		const form = page.getByRole('form', { name: 'Filter by a column' });
		await form.getByRole('combobox', { name: /^Column/ }).click();
		await page.getByRole('option', { name: /^Chunk id/ }).click();
		await form.getByLabel('From').fill('140');
		await form.getByRole('button', { name: 'Add filter' }).click();
	};
	await from140();
	await expect(shown(page, 'Atlas')).toHaveText('20 of 60 match');
	await expect(tools(page, 'Results')).toContainText('Chunk id ≥ 140');

	// A group of the legend is selected as far as it matches, and every count of the selection is that one.
	await tools(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	await page.getByRole('button', { name: /^Select cluster #1, 7 points/ }).click();
	await expect(shown(page, 'Atlas')).toHaveText('20 of 60 match · 7 selected');
	await expect(
		footer(page, 'Atlas').getByRole('button', { name: 'Send 7 items to a project' }),
	).toBeVisible();
	await page.getByRole('button', { name: 'Show as results' }).click();
	await expect(shown(page, 'Results')).toHaveText('7 of 20 selected rows match');
	// What the filter left out of it is selected, and listed, again once it is removed.
	await filters.getByRole('button', { name: 'Remove the filter Chunk id ≥ 140' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
	await expect(shown(page, 'Results')).toHaveText('20 rows of the atlas selection');
	await from140();
	await expect(shown(page, 'Atlas')).toHaveText('20 of 60 match · 7 selected');
	await expect(shown(page, 'Results')).toHaveText('7 of 20 selected rows match');
	await tools(page, 'Results').getByRole('button', { name: 'Clear the atlas selection' }).click();
	await page.getByRole('button', { name: 'Clear the selection' }).click();
	await atlasAtRest(page);
	const dimmed = (await atlasStats(page))!;
	expect(dimmed.pointsDrawn).toBe(60);
	await only.click();
	await expect.poll(async () => (await atlasStats(page))!.pointsDrawn).toBe(20);
	expect((await atlasStats(page))!.camera).toEqual(dimmed.camera);

	// Words searched for narrow it further, and are a chip on the map.
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('map');
	await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
	await expect(shown(page, 'Atlas')).toHaveText('7 of 60 match');
	await expect(filters).toContainText('“map”');
	await expect(page).toHaveURL(/only=1/);
	await page.reload();
	await expect(shown(page, 'Atlas')).toHaveText('7 of 60 match');
	await expect(only).toHaveAttribute('aria-pressed', 'true');

	// Of several words a match holds any, and the results are the best of those.
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('map harbour');
	await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
	await expect(shown(page, 'Atlas')).toHaveText(
		/^13 of 60 hold any of these words and meet the filters$/,
	);
	await expect(shown(page, 'Results')).toHaveText(/^The best \d+ of 13$/);

	// Nothing matches: the blank map says so.
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('xylograph');
	await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
	await expect(shown(page, 'Atlas')).toHaveText('0 of 60 match');
	await expect(page.getByText('Nothing on this map matches')).toBeVisible();
	await filters.getByRole('button', { name: 'Clear the search' }).click();
	await filters.getByRole('button', { name: 'Remove the filter Chunk id ≥ 140' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect(page).not.toHaveURL(/only=|where=|q=/);
});

test('the items a query’s answer names are shown on the map in a chip that removes them, narrowed by the filters; a view asks the query again, and one from a link once the reader says so', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?panel=query');
	const editor = page.getByRole('textbox', { name: 'SQL' });
	const toMap = footer(page, 'Query').getByRole('button', { name: 'Show on map' });
	await editor.fill(NONE);
	await page.getByRole('button', { name: 'Run', exact: true }).click();
	await expect(shown(page, 'Query')).toContainText('0');
	await expect(toMap).toHaveCount(0);
	await editor.fill(ITEMS);
	await page.getByRole('button', { name: 'Run', exact: true }).click();
	const chip = tools(page, 'Atlas').getByRole('group', { name: 'Filters' });
	const remove = chip.getByRole('button', { name: 'Clear the query’s items' });
	await toMap.click();

	await expect(shown(page, 'Atlas')).toHaveText('2 of 60 points lit');
	await expect(remove).toBeFocused();
	await expect(shown(page, 'Results')).toContainText('2 rows');
	await footer(page, 'Atlas').getByRole('button', { name: '1 not in this dataset' }).hover();
	await expect(page.getByText(/^Of the 3 items the answer names, 1 is not in/)).toBeVisible();
	await expect(chip).toContainText('Query: 2 rows');
	await expect(chip.getByRole('button', { name: 'Filters', exact: true })).toBeVisible();
	await expect(chip.getByTitle(ITEMS)).toBeVisible();
	await expect(page).not.toHaveURL(/SELECT/);
	await chip.getByRole('button', { name: /^Filters/ }).click();
	const form = page.getByRole('form', { name: 'Filter by a column' });
	await form.getByRole('combobox', { name: /^Column/ }).click();
	await page.getByRole('option', { name: /^Chunk id/ }).click();
	await form.getByLabel('From').fill('1');
	await form.getByRole('button', { name: 'Add filter' }).click();
	const narrowed = async (): Promise<void> => {
		await expect(shown(page, 'Results')).toHaveText('1 of 2 rows meets the filters');
		await expect(shown(page, 'Atlas')).toHaveText('1 of 60 points lit');
		await expect(page).toHaveURL(/where=chunk_id\.gte\.1/);
	};
	await narrowed();
	await newView(page, 'Two items');
	await remove.click();
	await expect(shown(page, 'Atlas')).toHaveText('57 of 60 match');
	await pickerOf(page).click();
	await page.getByRole('menuitemradio', { name: /^Two items/ }).click();
	await narrowed();

	const link = await sharedLink(page, 'Two items');
	let asked = 0;
	page.on('request', (request) => (asked += Number(request.url().includes('/query'))));
	await page.goto(link);
	await expect(chip).toContainText('Query not run');
	await expect(shown(page, 'Atlas')).toHaveText('57 of 60 match');
	expect(asked).toBe(0);
	await chip.getByRole('button', { name: 'Run the query' }).click();
	await expect(remove).toBeFocused();
	await narrowed();

	// On another search of the dataset, over a table of its own, the rows shown stay those of the items' table.
	await page.route(/\/datasets\/lake~acme%24letters\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		const { search } = body.declared;
		body.tables.captions = { ...body.tables.chunks, name: 'captions' };
		body.declared.searches = [
			{ ...search, name: 'default' },
			{ ...search, name: 'captions', row_table: 'captions' },
		];
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/datasets/lake~acme%24letters?panel=query&table=captions&where=chunk_id.gte.1');
	await editor.fill(ITEMS);
	await page.getByRole('button', { name: 'Run', exact: true }).click();
	const narrows = page.waitForRequest((request) => /\/tables\/[^/]+\/matches/.test(request.url()));
	await toMap.click();
	expect(new URL((await narrows).url()).pathname).toMatch(/\/tables\/chunks\/matches$/);
	await expect(shown(page, 'Results')).toHaveText('1 of 2 rows meets the filters');
});

test('a group of the map kept by a filter leaves the focus on the filter’s chip, in the map’s own window too', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await topical(page, context);
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	const keepsFocus = async (where: Page): Promise<void> => {
		await expect(shown(where, 'Atlas')).toHaveText('720 points');
		const legend = tools(where, 'Atlas').getByRole('button', { name: 'Legend' });
		if ((await legend.getAttribute('aria-pressed')) === 'false') await legend.click();
		await where.getByRole('button', { name: /^Select Shipping, / }).click();
		await tools(where, 'Atlas').getByRole('button', { name: 'Use as filter' }).press('Enter');
		const filters = tools(where, 'Atlas').getByRole('group', { name: 'Filters' });
		await expect(filters.getByRole('button', { name: /^Change the filter Subject/ })).toBeFocused();
		await filters.getByRole('button', { name: /^Remove the filter Subject/ }).press('Enter');
		await expect(filters.getByRole('button', { name: 'Filters', exact: true })).toBeFocused();
	};
	await keepsFocus(page);
	await page.unrouteAll();
	const window = await popOut(page, 'Atlas');
	await window.setViewportSize({ width: 1200, height: 800 });
	await keepsFocus(window);
});

test('a narrow atlas of several maps keeps its tools apart, and which map is shown is chosen from More', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await signIn(context, person('Ada'));
	// The stand-in's letters, as a dataset drawn on two maps.
	await page.route(/\/datasets\/lake~acme%24letters\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { declared: { atlas: { name: string }[] } };
		body.declared.atlas.push({ ...body.declared.atlas[0]!, name: 'caption' });
		await route.fulfill({ response: answer, json: body });
	});
	await page.route(/\/api\/atlas\/status\?/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { spaces: Record<string, boolean> };
		await route.fulfill({
			response: answer,
			json: { ...body, spaces: { ...body.spaces, caption: true } },
		});
	});
	await page.goto(
		'/datasets/lake~acme%24letters?where=chunk_id.gte.1&where=text.contains.a%20passage%20of',
	);
	await expect(shown(page, 'Atlas')).toHaveText(/ of 60 match$/);
	const maps = page.getByRole('group', { name: 'Map by' });
	await expect(maps.getByRole('button', { name: 'Caption' })).toBeVisible();
	for (let width = 500; width >= 290; width -= 30) {
		await narrow(page, 'Atlas', 1, 'ArrowRight', width);
		await toolbarHolds(page, 'Atlas', [/^Filters/, /^More$/]);
	}
	await expect(maps).toBeHidden();
	await openMore(page, 'Atlas');
	await maps.getByRole('button', { name: 'Caption' }).click();
	await expect(maps.getByRole('button', { name: 'Caption' })).toHaveAttribute(
		'aria-pressed',
		'true',
	);
});

test('a long filter is a chip whose remove is in reach, and filters that do not fit, a topic chosen in the tree among them, are counted on Filters and removed from its list', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await signIn(context, person('Ada'));
	const long =
		'the harbour master counted the ships, the barrels and the grain in the winter of 1850';
	const asked = [`text.contains.${long}`, 'title.contains.harbour', 'chunk_id.gte.0'];
	await page.goto(
		`/datasets/lake~acme%24letters?project=letters&${new URLSearchParams(asked.map((filter) => ['where', filter]))}`,
	);
	await expect(shown(page, 'Results')).toHaveText('0 matching rows');
	const filters = tools(page, 'Results').getByRole('group', { name: 'Filters' });
	const remove = filters.getByRole('button', { name: /^Remove the filter Text contains/ });
	await expect(remove).toBeVisible();
	await toolbarHolds(page, 'Results', [/^Filters/]);
	await page.getByRole('tab', { name: /^Tree/ }).click();
	await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
	await page.getByRole('button', { name: /^Letters — 3 rows/ }).focus();
	await page.keyboard.press('Enter');
	await narrow(page, 'Results', 1, 'ArrowLeft', 420);
	const button = filters.getByRole('button', { name: /^Filters/ });
	await expect(button).toHaveText(/·\s*4/);
	await toolbarHolds(page, 'Results', [/^Filters/]);
	await button.click();
	const listed = page.getByRole('list', { name: 'Filters on' });
	await listed.getByRole('button', { name: /^Remove the filter Text contains/ }).click();
	await expect(page).not.toHaveURL(/text\.contains/);
	await expect(page).toHaveURL(/topic\.eq\.Letters/);
	await expect(button).toHaveAccessibleName('Filters, 3 on');
	await page.getByRole('button', { name: 'Remove all filters' }).click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(button).toHaveAccessibleName('Filters');
});

test('an atlas widened past where its legend stands beside its points and narrowed again keeps its toolbar inside it', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await widen(page, 'Atlas', 1, 'ArrowLeft', 712);
	await tools(page, 'Atlas').getByRole('button', { name: 'Pan' }).click();
	await narrow(page, 'Atlas', 1, 'ArrowRight', 294);
	await toolbarHolds(page, 'Atlas', [/^More$/]);
});

test('a narrow tree keeps its layouts on the line at its root, shows its noise from More, and its folded path is walked by keyboard with the focus kept in it', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await page.getByRole('tab', { name: /^Tree/ }).click();
	await narrow(page, 'Tree', 1, 'ArrowRight', 282);
	// At the root the path is one short name: the layouts fit beside it as their icons.
	await toolbarHolds(page, 'Tree', [/^More$/]);
	await expect(tools(page, 'Tree').getByRole('group', { name: 'Tree layout' })).toBeVisible();
	// The rows no topic took are shown from More.
	await openMore(page, 'Tree');
	const tree = page.getByRole('region', { name: 'Tree', exact: true });
	await expect(tree.getByText('unclustered', { exact: true })).toHaveCount(0);
	await page.getByRole('button', { name: 'Show noise' }).click();
	await expect(page.getByRole('button', { name: 'Hide noise' })).toBeVisible();
	await expect(tree.getByText('unclustered', { exact: true })).toBeVisible();
	await page.keyboard.press('Escape');
	// Into a branch the path folds what is above behind its ellipsis; going back up by keyboard keeps the focus there.
	await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
	const crumbs = tools(page, 'Tree').getByRole('navigation', { name: 'Where in the tree' });
	const above = crumbs.getByRole('button', { name: 'Show the levels above' });
	await above.focus();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('menuitem', { name: 'All topics' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(above).toHaveCount(0);
	await expect
		.poll(() => crumbs.evaluate((nav) => nav.contains(document.activeElement)))
		.toBe(true);
});

test('an open select on the atlas toolbar stays on its line while the page narrows, and folds into More once closed', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	// The inspector open too, so the narrowed page leaves the atlas a third of it.
	await page.getByRole('link', { name: 'Player', exact: true }).click();
	const colour = tools(page, 'Atlas').getByRole('combobox', { name: /^Colour by/ });
	await colour.click();
	await expect(page.getByRole('listbox')).toBeVisible();
	await page.setViewportSize({ width: 900, height: 800 });
	await expect(() => toolbarFits(page, 'Atlas', [/^More$/])).toPass({ timeout: 10_000 });
	await expect(colour).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByRole('listbox')).toHaveCount(0);
	await colour.blur();
	await expect(colour).toHaveCount(0);
});

test('at 280 px wide each docked panel keeps its toolbar apart and inside it, a word dropped to its icon is a tooltip, and the footer keeps its count and action, not how long it took', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await signIn(context, person('Ada'));
	await page.clock.install();
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	const legend = tools(page, 'Atlas').getByRole('button', { name: 'Legend' });
	if (await legend.isVisible()) await legend.click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await slowly(page, /\/api\/search\/api\/search\?/, 1_500, () =>
		page.getByRole('searchbox', { name: /this dataset/ }).press('Enter'),
	);
	await expect(shown(page, 'Results')).toHaveText('3 results in 2 documents');
	await expect(slowLoad(page, 'Results')).toBeVisible();

	await narrow(page, 'Results', 1, 'ArrowLeft', 290);
	await toolbarHolds(page, 'Results', [/^Filters/, /^More$/]);
	// The search keeps a box to type in: Search gives up its word before the box gives up its width.
	await expect(
		tools(page, 'Results').getByRole('button', { name: 'Search', exact: true }),
	).toHaveText('', { useInnerText: true });
	expect(
		(await page.getByRole('searchbox', { name: /this dataset/ }).boundingBox())!.width,
	).toBeGreaterThanOrEqual(96);
	await expect(() => footerHolds(page, 'Results')).toPass();
	await expect(slowLoad(page, 'Results')).toBeHidden();
	await expect(footer(page, 'Results').getByRole('button', { name: /^Send/ })).toBeVisible();
	await tools(page, 'Results').getByRole('button', { name: 'Grid' }).click();
	await toolbarHolds(page, 'Results', [/^Filters/, /^More$/]);

	await narrow(page, 'Atlas', 1, 'ArrowRight', 290);
	await toolbarHolds(page, 'Atlas', [/selected/, /^More$/]);
	await expect(() => footerHolds(page, 'Atlas')).toPass();
	// The tool's word is its icon's tooltip, on focus as on hover.
	const lasso = tools(page, 'Atlas').getByRole('button', { name: 'Lasso' });
	await expect(lasso).toHaveText('', { useInnerText: true });
	await lasso.focus();
	const tip = page.getByText('Drag round points to select them; with Shift, to move the map', {
		exact: true,
	});
	await expect(tip).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(tip).toBeHidden();
	for (const panel of ['Graph', 'Tree']) {
		await page.getByRole('tab', { name: new RegExp(`^${panel}`) }).click();
		await expect(tools(page, panel)).toBeVisible();
		await toolbarHolds(page, panel, [/^More$/]);
		await expect(() => footerHolds(page, panel)).toPass();
		if (panel === 'Graph')
			await expect(tools(page, 'Graph').getByRole('button', { name: 'Overview' })).toBeVisible();
	}
	await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
	await toolbarHolds(page, 'Tree', [/^More$/, /^Collections$/]);
	// The Query panel's holds the most: how its answer is shown moves into More.
	await panelRow(page, 'Query').click();
	await tools(page, 'Query').getByRole('button', { name: 'Cypher' }).click();
	await toolbarHolds(page, 'Query', [/^SQL$/, /^Cypher$/, /^More$/]);
	const either = page.getByRole('group', { name: 'Show the answer as' });
	await expect(either).toBeHidden();
	await openMore(page, 'Query');
	await expect(either.getByRole('button', { name: 'Table' })).toBeVisible();
});

test('an atlas selection shown as results sends nothing until its rows are read, then exactly them', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await expect(tools(page, 'Atlas').getByRole('group', { name: 'View' })).toBeVisible();
	const legend = tools(page, 'Atlas').getByRole('button', { name: 'Legend' });
	if (await legend.isVisible()) await legend.click();
	await page.getByRole('button', { name: 'Select cluster #1, 20 points' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
	// A search's hits are listed, and sendable, before the selection is shown as the results.
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await page.getByRole('searchbox', { name: /this dataset/ }).press('Enter');
	await expect(shown(page, 'Results')).toHaveText('3 results in 2 documents');
	// The search lights what it finds, and the selection is what matches of it.
	await expect(shown(page, 'Atlas')).toHaveText('40 of 60 match · 1 selected');
	// The selection's rows are held back: until they come, the Results list nothing to send.
	let release: () => void = () => {};
	const held = new Promise<void>((done) => (release = done));
	await page.route(/\/api\/viewer\/api\/atlas\/chunks\?/, async (route) => {
		await held;
		await route.continue();
	});
	await tools(page, 'Atlas').getByRole('button', { name: 'Show as results' }).click();
	const send = footer(page, 'Results').getByRole('button', { name: /^Send/ });
	await expect(send).toBeDisabled();
	await expect(shown(page, 'Results')).toHaveText('Reading the selection…');
	release();
	await expect(shown(page, 'Results')).toHaveText('1 of 20 selected rows matches');
	await send.click();
	const posted = page.waitForRequest((req) =>
		req.url().endsWith('/api/annotator/projects/letters/items'),
	);
	await page
		.getByTestId('send-to-project')
		.getByRole('button', { name: 'Send 1 item', exact: true })
		.click();
	expect(((await posted).postDataJSON() as { items: unknown[] }).items).toHaveLength(1);
});

test('the send dialog proposes N items by the strategy, the person unticks one, and the send carries the proposal and the items left', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/datasets/lake~acme%24letters?project=letters&max=atlas');
	await page.getByRole('button', { name: 'Select cluster #0, 20 points' }).click();
	await footer(page, 'Atlas').getByRole('button', { name: 'Send 20 items to a project' }).click();
	const dialog = page.getByTestId('send-to-project');
	const some = dialog.getByRole('button', { name: 'Send only some of them…' });
	await expect(dialog.getByTestId('send-project')).toHaveAccessibleName('Project Letters (acme)');
	await expect(some).toHaveCount(0);
	await dialog.getByTestId('send-project').click();
	await page.getByRole('option', { name: 'Triage (acme)' }).click();
	await some.click();
	await expect(dialog.getByTestId('send-propose-count')).toBeFocused();
	await expect(dialog.getByTestId('send-propose-count')).toHaveValue('10');
	const count = dialog.getByTestId('send-propose-count');
	await count.fill('');
	expect(await dialog.getByTestId('send-propose-run').textContent()).toBe('Propose by sampling');
	await count.fill('2');
	await dialog.getByRole('button', { name: 'Propose 2 by sampling' }).click();

	await expect(dialog.getByTestId('send-proposal-summary')).toHaveText(
		'Sampling proposes 2 of 20 items',
	);
	// Each proposed item by its name, as the search's rows are named, its key the tooltip.
	const proposed = dialog.getByTestId('send-proposed');
	await expect(proposed).toHaveText([
		/^\s*A map of the harbour · page 1\s+Least sure · doubt 0\.62$/,
		/^\s*A letter from the harbour · page 1\s+Least sure · doubt 0\.21$/,
	]);
	await expect(proposed.last().getByTitle('letter-001/0')).toBeVisible();
	// The person unticks one, and asks for the items sampling did not choose too: the unticked one is still not sent.
	await dialog.getByRole('checkbox', { name: 'Send A map of the harbour · page 1' }).click();
	await dialog.getByTestId('send-every-candidate').getByRole('switch').click();
	const posted = page.waitForRequest((req) => req.url().endsWith('/projects/triage/items'));

	await dialog.getByRole('button', { name: 'Send 19 items', exact: true }).click();

	const sent = (await posted).postDataJSON() as {
		items: { source: { keys: string[] } }[];
		proposal: string;
	};
	const keys = sent.items.map((item) => item.source.keys[0]);
	expect(keys).toHaveLength(19);
	expect(keys).toContain('letter-001/0');
	expect(keys).not.toContain('map-003/0');
	expect(sent.proposal).toMatch(/^proposal-/);
	await expect(dialog.getByTestId('send-done')).toContainText('Sent 19 items');
});

test('a popped-out atlas opens its Help and More in its own window, and Escape there clears its selection whatever is open in the page', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	const opened = page.waitForEvent('popup');
	await page.getByRole('button', { name: 'Pop out Atlas' }).click();
	const window = await opened;
	await expect(shown(window, 'Atlas')).toHaveText('60 points');
	await tools(window, 'Atlas').getByRole('button', { name: 'More' }).click();
	await window.getByRole('button', { name: 'Help' }).click();
	await expect(window.getByRole('dialog', { name: 'How to use the map' })).toBeVisible();
	await expect(page.getByRole('dialog', { name: 'How to use the map' })).toHaveCount(0);
	await window.keyboard.press('Escape');
	await expect(window.getByRole('dialog', { name: 'How to use the map' })).toHaveCount(0);
	await window.keyboard.press('Escape');
	await expect(window.getByRole('dialog')).toHaveCount(0);
	// The focus is back on what opened it, so the keys go on from there.
	await expect(tools(window, 'Atlas').getByRole('button', { name: 'More' })).toBeFocused();

	// What every page answers to is answered from the panel's own window too, and there: the page's may stay behind it.
	await window.keyboard.press('Control+k');
	await expect(window.getByRole('dialog', { name: 'Go to' })).toBeVisible();
	await window.keyboard.press('Escape');
	await expect(window.getByRole('dialog')).toHaveCount(0);
	await window.keyboard.press('?');
	await expect(window.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
	await window.keyboard.press('Escape');
	await expect(window.getByRole('dialog')).toHaveCount(0);
	await page.getByRole('button', { name: 'Go to' }).click();
	await expect(page.getByRole('dialog', { name: 'Go to' })).toBeVisible();
	await window.bringToFront();
	await window.setViewportSize({ width: 1200, height: 800 });
	const legend = window.getByRole('region', { name: 'Legend' });
	await legend
		.getByRole('button', { name: /^Select / })
		.first()
		.click();
	await expect(shown(window, 'Atlas')).toContainText('selected');
	// Escape closes what is open over the panel first, and from the toolbar too then clears the selection.
	const more = tools(window, 'Atlas').getByRole('button', { name: 'More' });
	await more.click();
	await window.keyboard.press('Escape');
	await expect(window.getByRole('dialog')).toHaveCount(0);
	await expect(more).toBeFocused();
	await expect(shown(window, 'Atlas')).toContainText('selected');
	await window.keyboard.press('Escape');
	await expect(shown(window, 'Atlas')).toHaveText('60 points');

	// A button that goes with the selection hands the focus to the map, by Escape and pressed.
	const chip = tools(window, 'Atlas').getByRole('button', { name: 'Clear the selection' });
	const map = window.locator('[data-map]').filter({ has: window.getByTestId('atlas-canvas') });
	for (const key of ['Escape', 'Enter']) {
		await legend
			.getByRole('button', { name: /^Select / })
			.first()
			.click();
		await chip.focus();
		await window.keyboard.press(key);
		await expect(chip).toHaveCount(0);
		await expect(map).toBeFocused();
		await expect(map).toHaveAccessibleName('Map');
	}
});
