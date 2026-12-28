import { readFileSync } from 'node:fs';
import type { Locator, Page, Route } from '@playwright/test';
import { textContrast } from './contrast';
import { answerBytes, tableOf } from './arrow-answer';
import { pixelAt, pixelsIn } from './canvas-pixels';
import {
	crowdedTurns,
	LONG_RECORDING,
	noSoundPeaks,
	serveLongRecording,
	type ShortWaveform,
	serveTurns,
	type Turn,
} from './long-recording';
import { png } from './png';
import { canvasReading, rebuildsOf } from './readings';
import { asRecording, LATE_SOUND, refusePlay, serveFilm, serveLateSound } from './recording';
import { coarseLevel, serveSpectrogram, type Plan, type TileAsks } from './spectrogram';
import { expect, test, person, signIn, slowly, watchCsp } from './session';

// The dataset page's viewer, on the built app under its real CSP: a document's pages on the shared WebGPU image stage
// (Chromium's software adapter, the `webgpu` project in `playwright.config.ts`), and a recording's transport and
// transcript on the real media element.

const documents = (page: Page) => page.getByRole('list', { name: 'Documents' });
const player = (page: Page) => page.getByRole('region', { name: 'Player' });

async function open(page: Page, title: RegExp): Promise<void> {
	await documents(page).getByRole('button', { name: title }).click();
}

/** The colour of the image stage at the middle of its width and a third of its height, read from a screenshot: a WebGPU
 *  canvas's frame is not the page's to read back. A fitted page's ground is there, clear of the caption the fixture's
 *  pictures carry across their middle, whose texels the stage draws sharp when magnified. */
async function centreColour(page: Page, stage: Locator): Promise<[number, number, number]> {
	const png = await stage.screenshot();
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const scratch = new OffscreenCanvas(1, 1);
			const context = scratch.getContext('2d');
			if (!context) return [0, 0, 0] as [number, number, number];
			context.drawImage(bitmap, -Math.floor(bitmap.width / 2), -Math.floor(bitmap.height / 3));
			const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
			return [r, g, b] as [number, number, number];
		},
		[...png],
	);
}

/** `HTMLMediaElement.HAVE_CURRENT_DATA`: the element says it has the frame it stands at. */
const HAVE_CURRENT_DATA = 2;

/** How much of its stage a picture takes along the side that bounds it: nearly all of it once it is fitted. */
async function shareOfStage(stage: Locator): Promise<number> {
	const [width = 0, height = 0] = ((await stage.getAttribute('data-picture')) ?? '')
		.split('x')
		.map(Number);
	const box = await stage.boundingBox();
	return box ? Math.max(width / box.width, height / box.height) : 0;
}

/** A colour, not the grey of an empty stage: the picture is drawn. */
const coloured = ([r, g, b]: [number, number, number]): boolean =>
	Math.max(r, g, b) - Math.min(r, g, b) > 40;

test('a document’s pages are turned with the buttons and the keys, and each page’s own picture is drawn; a page turned away from while its picture is still on its way to the GPU never takes the stage', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// Opened from the list as a whole, its first page is described as every other is.
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);
	await player(page).getByRole('button', { name: 'Details' }).click();
	await expect(player(page).locator('dl')).toContainText('A letter from the harbour · page 1');

	// While `hold` is set, the page's GPU work is reported done only once it is let go: a picture's texture is then
	// made and filled, and waits there to be shown.
	await page.addInitScript(() => {
		const gate = { hold: false, held: 0, go: () => {} };
		let let_go = Promise.resolve();
		(window as unknown as { __gate: typeof gate }).__gate = gate;
		Object.defineProperty(gate, 'hold', {
			set(on: boolean) {
				let_go = on ? new Promise((resolve) => (gate.go = resolve)) : Promise.resolve();
				if (!on) gate.go();
			},
		});
		const done = GPUQueue.prototype.onSubmittedWorkDone;
		GPUQueue.prototype.onSubmittedWorkDone = async function (this: GPUQueue) {
			const waited = let_go;
			gate.held += 1;
			await done.call(this);
			await waited;
		};
	});
	const violations = await watchCsp(page);
	// Opened from its address, as a shared link opens it: the row is built from its keys alone, and the player still
	// names it by the document's title, as the list does, not by its id.
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=0');

	const viewer = player(page);
	await expect(viewer.getByTestId('viewer-title')).toHaveText('A letter from the harbour');
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 1 of 2');
	const stage = viewer.getByTestId('image-stage');
	await expect(stage).toHaveAttribute('data-fitted', /^[\d.]+x[\d.]+$/);
	await expect(
		viewer.getByRole('img', { name: 'A letter from the harbour, page 1 of 2' }),
	).toBeVisible();
	await expect.poll(async () => coloured(await centreColour(page, stage))).toBe(true);
	const first = await centreColour(page, stage);

	await viewer.getByRole('button', { name: 'Next page' }).click();
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 2 of 2');
	// What is said of the item is said of the page shown.
	const details = viewer.getByRole('button', { name: 'Details' });
	await details.click();
	await expect(viewer.locator('dl')).toContainText('A letter from the harbour · page 2');
	await details.click();
	await expect(viewer.getByRole('button', { name: 'Next page' })).toBeDisabled();
	await expect(
		viewer.getByRole('img', { name: 'A letter from the harbour, page 2 of 2' }),
	).toBeVisible();
	await expect
		.poll(async () => {
			const now = await centreColour(page, stage);
			return coloured(now) && now.some((c, i) => Math.abs(c - (first[i] ?? 0)) > 40);
		})
		.toBe(true);

	// The keys, on the focused page: the arrows and Page Up/Down turn it.
	await viewer.getByRole('group', { name: /page 2 of 2/ }).focus();
	await page.keyboard.press('ArrowLeft');
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 1 of 2');
	await page.keyboard.press('PageDown');
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 2 of 2');

	// Page 1 a square, page 2 a tall strip. Page 2's picture is held on its way to the GPU, the page turned back to page 1
	// meanwhile, whose picture never comes: the stage keeps the square, and the strip, let go after, is not shown.
	let serve: 'square' | 'strip' | 'never' = 'square';
	const turnedBack = new Promise<Route>((asked) =>
		page.route(/\/api\/signed-media\/[\w-]+$/, (route) => {
			if (route.request().method() !== 'GET') return route.fallback();
			if (serve === 'never') return asked(route);
			const body =
				serve === 'square' ? png(160, 160, () => [200, 60, 60]) : png(80, 320, () => [60, 60, 200]);
			return route.fulfill({
				body: Buffer.from(body),
				headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
			});
		}),
	);
	await page.keyboard.press('ArrowLeft');
	await expect(stage).toHaveAttribute('data-natural', '160x160');
	serve = 'strip';
	await page.evaluate(() => {
		const gate = (window as unknown as { __gate: { hold: boolean; held: number } }).__gate;
		gate.held = 0;
		gate.hold = true;
	});
	await page.keyboard.press('PageDown');
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 2 of 2');
	await expect
		.poll(() =>
			page.evaluate(() => (window as unknown as { __gate: { held: number } }).__gate.held),
		)
		.toBeGreaterThan(0);
	serve = 'never';
	await page.keyboard.press('ArrowLeft');
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 1 of 2');
	const unanswered = await turnedBack;
	await page.evaluate(() => {
		(window as unknown as { __gate: { hold: boolean } }).__gate.hold = false;
	});
	// Whatever the strip's upload does once let go, it is done within these frames.
	await page.evaluate(
		() => new Promise<void>((done) => setTimeout(() => requestAnimationFrame(() => done()), 500)),
	);
	await expect(stage).toHaveAttribute('data-natural', '160x160');
	await unanswered.fulfill({
		body: Buffer.from(png(160, 160, () => [200, 60, 60])),
		headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
	});
	expect(await violations()).toEqual([]);
});

test('a picture of a dataset with nothing to search is shown alone, its pages neither asked for nor said to be missing', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { declared: Record<string, unknown> };
		delete body.declared['search'];
		body.declared['searches'] = [];
		await route.fulfill({ response: answer, json: body });
	});
	const listed: string[] = [];
	page.on('request', (req) => {
		if (req.url().includes('/api/doc-chunks')) listed.push(req.url());
	});
	await page.goto('/datasets/lake~acme%24letters');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	await expect(player(page).getByTestId('image-stage')).toHaveAttribute(
		'data-fitted',
		/^[\d.]+x[\d.]+$/,
	);
	await expect(player(page).getByRole('alert')).toHaveCount(0);
	expect(listed).toEqual([]);
});

test('a document whose pages cannot be listed shows the page opened and says so, and lists them when asked again; what is slow to come says that it is awaited, and how long it took', async ({
	consoleGuard,
	page,
	context,
}) => {
	const parts = /\/api\/viewer\/api\/doc-chunks\?key=letter-001&/;
	consoleGuard.allowRefusal(500, parts, 'the test has the letter’s pages not be listed');
	await signIn(context, person('Ada'));
	await page.clock.install();
	await page.route(parts, (route) =>
		route.fulfill({ status: 500, json: { detail: 'the table was not read' } }),
	);
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=0');
	const viewer = player(page);
	const said = viewer.getByRole('alert');
	await expect(said).toHaveText('The pages could not be listed');
	await expect(said).toHaveAttribute('title', 'the table was not read');
	const stage = viewer.getByTestId('image-stage');
	await expect(stage).toHaveAttribute('data-fitted', /^[\d.]+x[\d.]+$/);

	await page.unroute(parts);
	await slowly(page, parts, 2_300, () => viewer.getByRole('button', { name: 'Try again' }).click());
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 1 of 2');
	await expect(said).toHaveCount(0);
	await expect(viewer.getByRole('button', { name: /^Took 2\.\d s$/ })).toBeVisible();

	const held = Promise.withResolvers<void>();
	await page.route(/\/api\/signed-media\/[\w-]+$/, async (route) => {
		await held.promise;
		await route.fallback();
	});
	await viewer.getByRole('button', { name: 'Next page' }).click();
	const awaited = viewer.getByRole('status').filter({ hasText: 'Loading the page…' });
	await expect(awaited.locator('..')).toHaveCSS('opacity', '1');
	held.resolve();
	await expect(awaited).toHaveCount(0);
	await expect(
		viewer.getByRole('img', { name: 'A letter from the harbour, page 2 of 2' }),
	).toBeVisible();
});

test('a page is zoomed with its controls, the wheel and the keyboard, and fitted again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A map of the harbour/);

	const viewer = player(page);
	const stage = viewer.getByTestId('image-stage');
	await expect(stage).toHaveAttribute('aria-busy', 'false');
	const level = viewer.getByTestId('zoom-level');
	const percent = async () => Number((await level.textContent())?.replace('%', ''));
	const fit = await percent();
	expect(fit).toBeGreaterThan(0);

	await viewer.getByRole('button', { name: 'Zoom in' }).click();
	expect(await percent()).toBeGreaterThan(fit);
	await viewer.getByRole('button', { name: 'Actual size' }).click();
	await expect(level).toHaveText('100%');
	await viewer.getByRole('button', { name: 'Fit to view' }).click();
	await expect(level).toHaveText(`${fit}%`);

	const box = (await stage.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, -300);
	await expect.poll(percent).toBeGreaterThan(fit);

	await viewer.getByRole('group', { name: 'A map of the harbour', exact: true }).focus();
	await page.keyboard.press('0');
	await expect(level).toHaveText(`${fit}%`);
	await page.keyboard.press('+');
	await expect.poll(percent).toBeGreaterThan(fit);
	await page.keyboard.press('-');
	await page.keyboard.press('-');
	await expect.poll(percent).toBeLessThan(fit);
});

test('media the viewer cannot sign is said plainly in the player, with no image, and a retry shows it', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/signed-media/,
		'the test fails the signing with a 500',
	);
	await signIn(context, person('Ada'));
	await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, (route) =>
		route.request().method() === 'POST'
			? route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } })
			: route.continue(),
	);
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A map of the harbour/);

	const viewer = player(page);
	await expect(viewer.getByRole('alert')).toHaveText("This item's media could not be loaded.");
	await expect(viewer.getByRole('img')).toHaveCount(0);

	await page.unroute(/\/api\/viewer\/api\/signed-media(\?.*)?$/);
	await viewer.getByRole('button', { name: 'Try again' }).click();
	await expect(viewer.getByRole('img', { name: 'A map of the harbour' })).toBeVisible();
	await expect(viewer.getByRole('alert')).toHaveCount(0);
});

for (const { kind, noun } of [
	{ kind: 'audio', noun: 'recording' },
	{ kind: 'video', noun: 'video' },
] as const) {
	test(`a ${noun} plays from the design system's transport: play, the keys, speed, mute, and its waveform and segments on the time strip @journey-play`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Ada'));
		await asRecording(page, kind);
		await page.goto('/datasets/lake~acme%24letters');
		await open(page, /A letter from the harbour/);

		const viewer = player(page);
		const element = viewer.locator(kind);
		await expect(element).toHaveAttribute('src', /\/api\/signed-media\//);
		// The transport is the page's own: the element draws no controls of its own.
		expect(await element.getAttribute('controls')).toBeNull();
		const transport = viewer.getByRole('group', { name: 'Playback' });
		// The time strip above it: the waveform the viewer decodes, and the two three-second segments on their lane.
		const strip = viewer.getByTestId('time-strip');
		await expect(strip).toHaveAttribute('data-ready', 'true');
		await expect(strip.locator('[data-row="parts"]')).toHaveAttribute('data-spans', '2');

		// Opened, it plays from the row's start; Pause stops it where it is.
		await transport.getByRole('button', { name: 'Pause' }).click();
		await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
		expect(await element.evaluate((el: HTMLMediaElement) => el.paused)).toBe(true);

		// The scrubber is a slider, named, read as a clock, and its arrows step five seconds.
		const scrubber = transport.getByRole('slider', { name: `Seek in the ${noun}` });
		await scrubber.focus();
		await page.keyboard.press('Home');
		await expect(scrubber).toHaveAttribute('aria-valuetext', '0:00 of 0:30');
		await page.keyboard.press('ArrowRight');
		await expect(scrubber).toHaveAttribute('aria-valuetext', '0:05 of 0:30');
		await expect
			.poll(() => element.evaluate((el: HTMLMediaElement) => Math.round(el.currentTime)))
			.toBe(5);
		await expect(viewer.getByTestId('viewer-position')).toHaveText('Segment 2 of 2 · 0:05');

		// Space on the viewer plays and pauses, from the start, so the recording does not run out while it plays.
		await scrubber.focus();
		await page.keyboard.press('Home');
		await expect(scrubber).toHaveAttribute('aria-valuetext', '0:00 of 0:30');
		await viewer.getByTestId('viewer-title').click();
		await page.keyboard.press('Space');
		await expect(transport.getByRole('button', { name: 'Pause' })).toBeVisible();
		await page.keyboard.press('Space');
		const play = transport.getByRole('button', { name: 'Play', exact: true });
		await expect(play).toBeVisible();

		// The viewer's keys are its own on one of its buttons too, but for Space, which presses the button.
		await scrubber.focus();
		await page.keyboard.press('Home');
		await play.focus();
		await page.keyboard.press('ArrowRight');
		await expect(scrubber).toHaveAttribute('aria-valuetext', '0:05 of 0:30');
		await page.keyboard.press('k');
		await expect(transport.getByRole('button', { name: 'Pause' })).toBeVisible();
		await page.keyboard.press('Space');
		await expect(play).toBeVisible();

		await transport.getByRole('button', { name: /^Playback speed 1×/ }).click();
		expect(await element.evaluate((el: HTMLMediaElement) => el.playbackRate)).toBe(1.25);
		await transport.getByRole('button', { name: 'Mute' }).click();
		expect(await element.evaluate((el: HTMLMediaElement) => el.muted)).toBe(true);
		await expect(transport.getByRole('button', { name: 'Unmute' })).toBeVisible();

		// M is the sound button's key and does what it does: silenced by its slider, the recording sounds again.
		const volume = transport.getByRole('slider', { name: 'Volume' });
		await volume.focus();
		await page.keyboard.press('Home');
		await expect(volume).toHaveAttribute('aria-valuetext', '0%');
		await page.keyboard.press('m');
		await expect(volume).toHaveAttribute('aria-valuetext', '100%');
		await expect(transport.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
	});
}

test('a link to a part a recording does not have says so and plays nothing', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'audio');
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=99&panel=player');
	await expect(player(page).getByRole('alert')).toHaveText('No such part');
	await expect(player(page).getByTestId('viewer-title')).toHaveText('A letter from the harbour');
	await expect(player(page).locator('audio')).toHaveCount(0);
});

for (const { kind, noun } of [
	{ kind: 'audio', noun: 'recording' },
	{ kind: 'video', noun: 'film' },
] as const)
	test(`a ${noun} opened after another goes to its hit and plays, and until its link is signed nothing of the other plays or is said`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Ada'));
		await asRecording(page, kind);
		if (kind === 'video') await serveFilm(page, 30);
		await page.goto('/datasets/lake~acme%24letters?q=harbour');
		const hit = (text: RegExp) =>
			page.getByRole('list', { name: 'Search results' }).getByRole('button', { name: text });
		const element = player(page).locator(kind);
		const state = () =>
			element.evaluate((el: HTMLMediaElement) => ({ at: el.currentTime, paused: el.paused }));
		await hit(/The harbour master counted twelve/).click();
		await expect.poll(async () => (await state()).at).toBeGreaterThan(3);
		const first = await element.getAttribute('src');

		// The next one's link is slow to be signed.
		let sign = (): void => {};
		const signed = new Promise<void>((done) => (sign = done));
		await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, async (route) => {
			await signed;
			await route.fallback();
		});
		await hit(/Soundings along the harbour mouth/).click();
		await expect(player(page).getByTestId('viewer-title')).toHaveText('A map of the harbour');
		await expect.poll(state).toEqual({ at: 0, paused: true });
		await expect(player(page).getByRole('button', { name: 'Play', exact: true })).toBeDisabled();
		if (kind === 'video')
			await expect(player(page).getByRole('status').getByText('Loading the video…')).toBeVisible();
		sign();
		await expect(element).toHaveAttribute('src', /signed-media/);
		expect(await element.getAttribute('src')).not.toBe(first);
		await expect.poll(async () => (await state()).at).toBeGreaterThan(0);
		expect((await state()).paused).toBe(false);

		// And back to the first, whose link the page has: at its own moment, three seconds in.
		await hit(/The harbour master counted twelve/).click();
		await expect.poll(async () => (await state()).at).toBeGreaterThan(3);
		expect((await state()).paused).toBe(false);
	});

test('an hour-long recording’s scrubber has the same thousand positions as a short one’s, and a press on its middle seeks to the middle; paused, the strip’s view goes to the playhead at the zoom it has, from the scrubber and from the keys, and shows it where it stopped playing', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'audio', {}, 3600);
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

	const viewer = player(page);
	const element = viewer.locator('audio');
	const transport = viewer.getByRole('group', { name: 'Playback' });
	const scrubber = transport.getByRole('slider', { name: 'Seek in the recording' });
	await expect(scrubber).toHaveAttribute('aria-valuetext', /of 1:00:00$/);
	await transport.getByRole('button', { name: 'Pause' }).click();
	await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	// A slider computes something for every position it can take on every change of its value; the scrubber's are a
	// fixed thousand (`SCRUB_STEPS`) whatever the length.
	await expect(scrubber).toHaveAttribute('aria-valuemax', '1000');

	// The strip zoomed in on the start, half a minute of the hour.
	const strip = viewer.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await strip.focus();
	for (let i = 0; i < 12; i += 1) await page.keyboard.press('+');
	const zoom = await strip.getAttribute('data-pixel-seconds');
	expect((await shownView(strip))[1]).toBeLessThan(40);

	// A press on the middle of the scrubber seeks to the middle of the hour.
	const box = await transport
		.locator('[data-slot="slider"]')
		.filter({ has: page.getByRole('slider', { name: 'Seek in the recording' }) })
		.boundingBox();
	if (!box) throw new Error('the scrubber is not laid out');
	// The element's next `seeked` is awaited, armed before the press so it cannot be missed.
	await element.evaluate((el: HTMLMediaElement) => {
		const landed = new Promise<number>((done) =>
			el.addEventListener('seeked', () => done(el.currentTime), { once: true }),
		);
		Object.assign(el, { landed });
	});
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	const landed = await element.evaluate(
		(el: HTMLMediaElement) => (el as HTMLMediaElement & { landed: Promise<number> }).landed,
	);
	expect(Math.round(landed)).toBe(1800);
	await expect(scrubber).toHaveAttribute('aria-valuetext', '30:00 of 1:00:00');
	expect((await shownView(strip))[1]).toBeGreaterThan(1800);

	// Back from there with the Player's own key, five seconds a press, out of the view on its other side.
	await strip.focus();
	for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowLeft');
	await expect(scrubber).toHaveAttribute('aria-valuetext', '29:30 of 1:00:00');
	expect((await shownView(strip))[0]).toBeLessThan(1770);
	await expect(strip).toHaveAttribute('data-pixel-seconds', zoom ?? '');

	// The scrubber's own arrows add up too, however quickly they are pressed.
	await scrubber.focus();
	for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowRight');
	await expect(scrubber).toHaveAttribute('aria-valuetext', '30:00 of 1:00:00');

	// At the closest zoom, some milliseconds of the hour, it stops past where the strip last drew it.
	await strip.focus();
	for (let i = 0; i < 40; i += 1) await page.keyboard.press('+');
	const sounded = (): Promise<number> => element.evaluate((el: HTMLMediaElement) => el.currentTime);
	await transport.getByRole('button', { name: 'Play', exact: true }).click();
	await expect.poll(sounded).toBeGreaterThan(1800.2);
	await transport.getByRole('button', { name: 'Pause' }).click();
	await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	/** The strip's length in seconds, and whether the playhead stands on it. */
	const shows = async (): Promise<{ seconds: number; playhead: boolean }> => {
		const at = await sounded();
		return strip.evaluate((el: HTMLElement, t) => {
			const from = Number(el.dataset['from']);
			const seconds = Number(el.dataset['pixelSeconds']) * el.clientWidth;
			return { seconds, playhead: from <= t && t <= from + seconds };
		}, at);
	};
	expect((await shows()).seconds).toBeLessThan(1);
	await expect.poll(async () => (await shows()).playhead).toBe(true);
});

test('a diarized 85-minute video in the inspector draws its picture three quarters of the panel wide or more with the synced views under it, its speakers on the time strip; maximized, the views take a narrow column beside the picture that folds away', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// The letters declare a knowledge graph too, so the dock opens as it does for such a dataset: the player right of the
	// views. The media is a real film whose header says 85 minutes, as long as the owner's recordings.
	await asRecording(page, 'video', {}, 30, { diarization: 'turns' });
	await serveFilm(page, 85 * 60);
	const turns = [
		{ turn_id: 0n, speaker_label: 'Speaker A', start: 0, end: 2.5 },
		{ turn_id: 1n, speaker_label: 'Speaker B', start: 2.5, end: 4 },
		{ turn_id: 2n, speaker_label: 'Speaker A', start: 4, end: 6 },
	];
	await page.route(/\/api\/viewer\/api\/diarization\?/, (route) =>
		route.fulfill({
			body: Buffer.from(
				answerBytes(tableOf(turns, { metadata: { built: 'true', doc_id: 'doc' } })),
			),
			contentType: 'application/vnd.apache.arrow.stream',
		}),
	);
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

	const viewer = player(page);
	const strip = viewer.getByTestId('time-strip');
	await expect(strip.locator('[data-row="speakers"]')).toHaveAttribute('data-spans', '3');
	await expect(strip.locator('[data-row="parts"]')).toHaveAttribute('data-spans', '2');
	await expect(viewer.getByTestId('clock')).toContainText('1:25:00');

	// The picture, as the stage draws it (its on-screen size, `data-picture`), is three quarters of the panel's width or more.
	const stage = viewer.getByTestId('viewer-media').getByTestId('image-stage');
	const pictureShare = async (): Promise<number> => {
		const [w] = ((await stage.getAttribute('data-picture')) ?? '0x0').split('x').map(Number);
		const panel = await viewer.getByTestId('viewer').boundingBox();
		return (w ?? 0) / (panel?.width ?? Infinity);
	};
	await expect.poll(pictureShare).toBeGreaterThanOrEqual(3 / 4);
	expect(coloured(await centreColour(page, stage))).toBe(true);

	// The inspector is as tall as the dock: the picture, the strip, the transport and the synced views stand in one
	// column, and nothing of the viewer is scrolled out of the panel.
	const views = viewer.getByRole('region', { name: 'Synced views' });
	const whole = viewer.getByTestId('viewer');
	const hidden = () => whole.evaluate((el) => el.scrollHeight - el.clientHeight);
	expect(await hidden()).toBe(0);
	expect((await views.boundingBox())!.width).toBeCloseTo((await whole.boundingBox())!.width, -1);

	// Maximized, a wide panel: the views take a column of their own, as tall as the panel under its header.
	await page.getByRole('button', { name: 'Maximize Player' }).click();
	await viewer.getByRole('button', { name: 'Speakers', exact: true }).click();
	await expect(viewer.getByRole('button', { name: /^Speaker B from / })).toBeVisible();
	expect(await hidden()).toBe(0);
	const [panel, beside] = [await whole.boundingBox(), await views.boundingBox()];
	expect(beside && panel && beside.height / panel.height).toBeGreaterThan(0.6);
	await viewer.getByRole('button', { name: 'Transcript', exact: true }).click();
	await expect(viewer.getByRole('region', { name: 'Transcript' })).toBeVisible();
	expect(beside && beside.width).toBeLessThanOrEqual(18 * 16 + 1);

	// Folded, the views give the picture their width, and the fold is the reader's in this browser: it holds when the
	// item is opened again.
	const media = viewer.getByTestId('viewer-media');
	const roomBefore = (await media.boundingBox())?.width ?? 0;
	await viewer.getByTestId('views-fold').click();
	await expect(views).toHaveAttribute('data-folded', 'true');
	await expect
		.poll(async () => (await media.boundingBox())?.width ?? 0)
		.toBeGreaterThan(roomBefore + 150);
	expect(await pictureShare()).toBeGreaterThanOrEqual(1 / 3);
	await page.reload();
	await expect(player(page).getByRole('region', { name: 'Synced views' })).toHaveAttribute(
		'data-folded',
		'true',
	);
	await player(page).getByTestId('views-fold').click();
	await expect(views).toHaveAttribute('data-folded', 'false');
	await page.getByRole('button', { name: 'Restore' }).click();

	// A turn is named under the pointer, and while the strip has the focus the turn at the playhead is said.
	const element = viewer.locator('video');
	await viewer
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();
	await element.evaluate((el: HTMLMediaElement) => (el.currentTime = 3));
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	// The strip's view, zoomed in on the first seconds where the turns are: + about the playhead at 3 s.
	await strip.focus();
	for (let i = 0; i < 14; i += 1) await page.keyboard.press('+');
	const [from = 0, to = 1] = ((await strip.getAttribute('data-view')) ?? '').split('-').map(Number);
	expect(from <= 3.25 && 3.25 <= to).toBe(true);
	// The speakers' row lies under the ruler (18 px) and the waveform (28 px): Speaker B speaks from 2.5 s to 4 s.
	await page.mouse.move(box.x + (box.width * (3.25 - from)) / (to - from), box.y + 18 + 28 + 8);
	await expect(strip.getByTestId('strip-named')).toHaveText('Speaker B · 0:02.5–0:04.0');
	await page.mouse.move(box.x + box.width / 2, box.y - 40);
	await strip.focus();
	await expect(strip.getByTestId('strip-speaking')).toHaveText('Speakers: Speaker B');
	// Two turns that meet stay two: a pixel of the panel is left between Speaker B's, which ends at 4 s, and Speaker
	// A's, which begins there. Read across the meeting at the turns' mid-height, against the lane's own ground under
	// them.
	const [shownFrom = 0, shownTo = 1] = ((await strip.getAttribute('data-view')) ?? '')
		.split('-')
		.map(Number);
	// The meeting at 4 s is in the view, with room to read either side of it.
	expect(shownTo).toBeGreaterThan(4.1);
	const meeting = Math.round(box.x + (box.width * (4 - shownFrom)) / (shownTo - shownFrom));
	// The speakers' lane begins under the ruler (18 px) and the film's waveform (28 px) and is 16 px tall; a turn is
	// drawn from 2 px under its top to 3 px over its bottom, so 8 px down is inside a turn and 14 px down is the lane's
	// ground under it. In CSS pixels, which the suite's one device pixel each makes the pixels read.
	const lane = Math.round(box.y) + 18 + 28;
	const apart = (a: number[], b: number[]): number =>
		Math.abs((a[0] ?? 0) - (b[0] ?? 0)) +
		Math.abs((a[1] ?? 0) - (b[1] ?? 0)) +
		Math.abs((a[2] ?? 0) - (b[2] ?? 0));
	await expect
		.poll(async () => {
			const across = await pixelsIn(page, { x: meeting - 4, y: lane + 8, width: 8, height: 1 });
			const [ground = [0, 0, 0]] = await pixelsIn(page, {
				x: meeting - 4,
				y: lane + 14,
				width: 1,
				height: 1,
			});
			return across.filter((pixel) => apart(pixel, ground) < 12).length;
		})
		.toBe(1);

	// Each speaker's fill stands at 3:1 or more on the panel it is drawn on, in both modes (WCAG 2.2 § 1.4.11), and every
	// two speakers' fills, the other speakers' grey among them, stay apart: at least 0.15 in OKLab, and 0.10 as a
	// deuteranope or a protanope sees them (Machado et al. 2009, full severity, applied to linear sRGB).
	const palette = await page.evaluate(() => {
		const context = document
			.createElement('canvas')
			.getContext('2d', { willReadFrequently: true })!;
		const linear = (css: string): number[] => {
			context.fillStyle = '#000';
			context.fillStyle = css;
			context.fillRect(0, 0, 1, 1);
			return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => {
				const x = v / 255;
				return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
			});
		};
		const luminance = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
		const oklab = ([r = 0, g = 0, b = 0]: number[]): number[] => {
			const l = Math.cbrt(0.4122214708 * r + 0.5363619242 * g + 0.0514459929 * b);
			const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
			const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
			return [
				0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
				1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
				0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
			];
		};
		const seenBy = (matrix: number[][]) => (c: number[]) =>
			matrix.map((row) =>
				Math.min(
					1,
					Math.max(
						0,
						row.reduce((sum, k, i) => sum + k * (c[i] ?? 0), 0),
					),
				),
			);
		const sights = {
			normal: (c: number[]) => c,
			deuteranopia: seenBy([
				[0.367322, 0.860646, -0.227968],
				[0.280085, 0.672501, 0.047413],
				[-0.01182, 0.04294, 0.968881],
			]),
			protanopia: seenBy([
				[0.152286, 1.052583, -0.204868],
				[0.114503, 0.786281, 0.099216],
				[-0.003882, -0.048116, 1.051998],
			]),
		};
		const contrast: number[] = [];
		const apart: Record<string, number> = {};
		for (const mode of ['light', 'dark']) {
			const scope = document.createElement('div');
			scope.className = mode;
			const probe = document.createElement('span');
			scope.append(probe);
			document.body.append(scope);
			probe.style.backgroundColor = 'var(--card)';
			const panel = luminance(linear(getComputedStyle(probe).backgroundColor));
			const fills = ['1', '2', '3', '4', '5', '6', '7', 'other'].map((n) => {
				probe.style.color = `var(--speaker-${n})`;
				return linear(getComputedStyle(probe).color);
			});
			scope.remove();
			for (const fill of fills) {
				const y = luminance(fill);
				contrast.push((Math.max(y, panel) + 0.05) / (Math.min(y, panel) + 0.05));
			}
			for (const [sight, see] of Object.entries(sights)) {
				const seen = fills.map((f) => oklab(see(f)));
				let least = Infinity;
				for (let i = 0; i < seen.length; i += 1)
					for (let j = i + 1; j < seen.length; j += 1)
						least = Math.min(
							least,
							Math.hypot(...(seen[i] ?? []).map((v, k) => v - (seen[j]?.[k] ?? 0))),
						);
				apart[`${mode} ${sight}`] = Number(least.toFixed(3));
			}
		}
		return { contrast: Math.min(...contrast), apart };
	});
	expect(palette.contrast).toBeGreaterThanOrEqual(3);
	for (const [seen, least] of Object.entries(palette.apart))
		expect(least, seen).toBeGreaterThanOrEqual(seen.endsWith('normal') ? 0.15 : 0.1);

	// The keyboard reaches the viewer's parts in the order they are read: the picture, the strip, the transport, then
	// the synced views, at the default size and with the player maximized, where the views keep their narrow column.
	const order = async (): Promise<string[]> => {
		await viewer
			.getByTestId('viewer-media')
			.getByRole('group', { name: 'A letter from the harbour' })
			.first()
			.focus();
		const seen: string[] = [];
		for (let i = 0; i < 30; i += 1) {
			await page.keyboard.press('Tab');
			const zone = await page.evaluate(() => {
				const at = document.activeElement;
				if (at?.closest('[data-testid="time-strip"]')) return 'strip';
				if (at?.closest('[data-testid="media-transport"]')) return 'transport';
				if (at?.closest('section[aria-label="Synced views"]')) return 'views';
				return null;
			});
			if (zone && !seen.includes(zone)) seen.push(zone);
		}
		return seen;
	};
	expect(await order()).toEqual(['strip', 'transport', 'views']);
	await page.getByRole('button', { name: 'Maximize Player' }).click();
	await expect.poll(pictureShare).toBeGreaterThan(0.5);
	expect((await views.boundingBox())?.width).toBeLessThanOrEqual(18 * 16 + 1);
	expect(await order()).toEqual(['strip', 'transport', 'views']);
});

test('a film whose first copies the GPU refuses, as of a frame the browser has not handed over yet, is drawn from the next frame it presents', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'video');
	await serveFilm(page, 60);
	// What Chromium answers a copy of a frame its decoder's thread has not handed over: here to the first three asked for.
	await page.addInitScript(() => {
		const copy = GPUQueue.prototype.copyExternalImageToTexture;
		let refused = 0;
		GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
			if (source.source instanceof HTMLVideoElement && refused < 3) {
				refused += 1;
				throw new DOMException(
					"Failed to import texture from video element that doesn't have back resource.",
					'OperationError',
				);
			}
			return copy.call(this, source, ...rest);
		};
	});
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);
	const stage = player(page).getByTestId('viewer-media').getByTestId('image-stage');
	await expect(stage).toHaveAttribute('data-natural', /^\d+x\d+$/);
	await expect.poll(async () => coloured(await centreColour(page, stage))).toBe(true);
});

test('a paused film whose first frame came before the GPU device is drawn, fitted, once there is one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'video');
	await serveFilm(page, 60);
	await refusePlay(page);
	// The app's one device is given when the test says so, as a slow driver gives it.
	await page.addInitScript(() => {
		const request = GPUAdapter.prototype.requestDevice;
		const given = new Promise<void>((give) => Object.assign(window, { giveDevice: give }));
		GPUAdapter.prototype.requestDevice = async function (...asked) {
			await given;
			return request.apply(this, asked);
		};
	});
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);
	const element = player(page).locator('video');
	await expect
		.poll(() => element.evaluate((video: HTMLVideoElement) => video.readyState))
		.toBeGreaterThanOrEqual(HAVE_CURRENT_DATA);
	const stage = player(page).getByTestId('viewer-media').getByTestId('image-stage');
	await expect(stage).not.toHaveAttribute('data-natural', /x/);
	await page.evaluate(() => (window as unknown as { giveDevice: () => void }).giveDevice());
	await expect(stage).toHaveAttribute('data-natural', /^\d+x\d+$/);
	await expect.poll(() => shareOfStage(stage)).toBeGreaterThan(0.8);
	expect(coloured(await centreColour(page, stage))).toBe(true);
});

test('a video whose link stops serving plays on from a renewed link, which the closing stage leaves on the element', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		403,
		/\/api\/viewer\/api\/signed-media\//,
		'the test makes the video’s link stop serving',
	);
	await signIn(context, person('Ada'));
	await asRecording(page, 'video');
	// Every time the page empties a media element's source (`src = ""`, which stops and unloads it) is recorded.
	await page.addInitScript(() => {
		const emptied: string[] = [];
		Object.assign(window, { emptied });
		const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
		Object.defineProperty(HTMLMediaElement.prototype, 'src', {
			...src,
			set(this: HTMLMediaElement, value: string) {
				if (value === '') emptied.push(this.currentSrc);
				src?.set?.call(this, value);
			},
		});
	});
	// A real film (the demo's, as the viewer served it: `seeded-answers.json`), so the stage draws its frames. The first
	// link of the element serves the film's start and then stops serving, as a link that expires mid-play does; every
	// later link serves it whole.
	const recorded = JSON.parse(
		readFileSync(new URL('./seeded-answers.json', import.meta.url), 'utf8'),
	) as Record<string, { bytes?: string }>;
	const film = Buffer.from(recorded['/__media/f1a07c3e9d2b4e68']?.bytes ?? '', 'base64');
	let first: string | null = null;
	await page.route('**/api/viewer/api/signed-media/*', async (route) => {
		const url = route.request().url();
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		// The element asks in byte ranges; a picture's link (the row's thumbnail) does not, and is the stand-in's.
		if (!range) return route.fallback();
		first ??= url;
		const from = Number(range[1]);
		if (url === first && from > 0) {
			// Refused once the first frames are drawn, as a link expires while the film plays.
			await new Promise((done) => setTimeout(done, 1500));
			return route.fulfill({ status: 403, json: { detail: 'the media URL expired' } });
		}
		const to = url === first ? Math.min(film.length, 81920) - 1 : film.length - 1;
		return route.fulfill({
			status: 206,
			body: film.subarray(from, to + 1),
			contentType: 'video/webm',
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${film.length}` },
		});
	});
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

	const element = player(page).locator('video');
	// A fresh link is signed and the element plays from it.
	await expect
		.poll(() =>
			element.evaluate((el: HTMLVideoElement, old) => (el.src !== old ? el.src : ''), first),
		)
		.toMatch(/\/api\/signed-media\//);
	await expect
		.poll(() => element.evaluate((el: HTMLVideoElement) => el.readyState), { timeout: 10_000 })
		.toBeGreaterThanOrEqual(2);
	await expect(element).toHaveAttribute('src', /\/api\/signed-media\//);
	await expect(player(page).getByRole('alert')).toHaveCount(0);
	// Nothing emptied the element on the way: the stage drawing its frames leaves the element's source to its holder.
	expect(await page.evaluate(() => (window as unknown as { emptied: string[] }).emptied)).toEqual(
		[],
	);

	// Stopped inside its last frame, Play starts the film over.
	const playback = player(page).getByRole('group', { name: 'Playback' });
	await element.evaluate((el: HTMLVideoElement) => el.pause());
	const clock = () => element.evaluate((el: HTMLVideoElement) => el.currentTime);
	const last = (await element.evaluate((el: HTMLVideoElement) => el.duration)) - 0.02;
	await element.evaluate((el: HTMLVideoElement, at) => (el.currentTime = at), last);
	await expect.poll(clock).toBeCloseTo(last, 3);
	await playback.getByRole('button', { name: 'Play', exact: true }).click();
	await expect.poll(clock).toBeLessThan(last / 2);
	await expect.poll(clock).toBeGreaterThan(0.1);
});

for (const kind of ['audio', 'video'] as const)
	test(`maximizing the player and restoring it keeps where it is in the ${kind === 'audio' ? 'recording' : 'film'}, paused or playing, also when it is restored before the media is read`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Ada'));
		await asRecording(page, kind, {
			1: 'The harbour master counted twelve ships and wrote every name into the harbour ledger before nightfall.',
		});
		await page.goto('/datasets/lake~acme%24letters');
		await open(page, /A letter from the harbour/);
		const viewer = player(page);
		const playback = viewer.getByRole('group', { name: 'Playback' });
		const element = () => viewer.locator(kind);
		const state = () =>
			element().evaluate((el: HTMLMediaElement) => ({ at: el.currentTime, paused: el.paused }));
		// Paused at the second line, past the item's start.
		await playback.getByRole('button', { name: 'Pause' }).click();
		await viewer
			.getByRole('region', { name: 'Transcript' })
			.getByRole('listitem')
			.nth(1)
			.getByRole('button')
			.click();
		await playback.getByRole('button', { name: 'Pause' }).click();
		const { at } = await state();
		expect(at).toBeGreaterThanOrEqual(3);
		await page.getByRole('button', { name: 'Maximize Player' }).click();
		await expect
			.poll(async () => {
				const now = await state();
				return [Math.abs(now.at - at) < 0.25, now.paused];
			})
			.toEqual([true, true]);
		// Restored before the maximized player had the media's metadata: the player after it still goes on from there.
		let release = (): void => {};
		const held = new Promise<void>((done) => (release = done));
		await page.route(/\/api\/signed-media\/[^/?]+/, async (route) => {
			await held;
			await route.fallback();
		});
		await page.getByRole('button', { name: 'Restore' }).click();
		await page.getByRole('button', { name: 'Maximize Player' }).click();
		await page.getByRole('button', { name: 'Restore' }).click();
		release();
		await expect
			.poll(async () => {
				const now = await state();
				return [Math.abs(now.at - at) < 0.25, now.paused];
			})
			.toEqual([true, true]);
		// Playing, it plays on from there, maximized and restored.
		await playback.getByRole('button', { name: 'Play', exact: true }).click();
		await expect.poll(async () => (await state()).at).toBeGreaterThan(at);
		await page.getByRole('button', { name: 'Maximize Player' }).click();
		await page.getByRole('button', { name: 'Restore' }).click();
		await expect
			.poll(async () => {
				const now = await state();
				return [now.at >= at, now.paused];
			})
			.toEqual([true, false]);
	});

test('the transcript follows the playhead, a line seeks, and the item’s details say each fact, two of one name included', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'audio', {
		1: 'The harbour master counted twelve ships and wrote every name into the harbour ledger before nightfall.',
	});
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=0');

	const viewer = player(page);
	const transcript = viewer.getByRole('region', { name: 'Transcript' });
	const lines = transcript.getByRole('listitem');
	await expect(lines).toHaveCount(2);
	await viewer
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();

	// A line pressed plays from its start, and is the current line with its current word marked.
	await lines.nth(1).getByRole('button').click();
	await expect(lines.nth(1).getByRole('button')).toHaveAttribute('aria-current', 'true');
	await expect(lines.nth(0).getByRole('button')).not.toHaveAttribute('aria-current', 'true');
	expect(
		await viewer.locator('audio').evaluate((el: HTMLMediaElement) => el.currentTime),
	).toBeGreaterThanOrEqual(3);
	await viewer
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();
	const word = lines.nth(1).locator('[data-current-word]');
	await expect(word).toHaveCount(1);

	// The item's caption, and what its writer calls so.
	await viewer.getByRole('button', { name: 'Details' }).click();
	await expect(viewer.locator('dl')).toHaveText(
		/^\s*Caption\s*A letter from the harbour.*Caption\s*Letters\s*$/,
	);

	// The current word reads at 4.5:1 or better, in light and in dark.
	expect(await textContrast(word)).toBeGreaterThanOrEqual(4.5);
	await page.emulateMedia({ colorScheme: 'dark' });
	await expect(page.locator('html')).toHaveClass(/dark/);
	expect(await textContrast(word)).toBeGreaterThanOrEqual(4.5);
});

/** The three-hour recording (`long-recording.ts`) opened in the player and paused, with `turns` on its speakers lane:
 *  the strip, ready, and its box on the page. */
test('a recording that states less than it plays is spanned by its strip and its scrubber on its waveform’s length, and a press on the strip seeks past what its element states', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// The row would play as it opens: refused, so the element reads its stream only as far as the seek to the row's
	// start needs, and what it states is the same on every run.
	await refusePlay(page);
	await asRecording(page, 'audio');
	await serveLateSound(page);
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

	const viewer = player(page);
	const element = viewer.locator('audio');
	const transport = viewer.getByRole('group', { name: 'Playback' });
	const strip = viewer.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	// Where the press seeks to: short of the 4.99 s the sound plays to, past what the element states (its 3.03 s, and
	// what it read for the seek to the row's start, 2 s in).
	const target = 4.95;
	await expect
		.poll(() => element.evaluate((el: HTMLMediaElement) => el.duration))
		.toBeGreaterThan(3);
	expect(await element.evaluate((el: HTMLMediaElement) => el.duration)).toBeLessThan(4.5);
	await expect(transport.getByRole('slider', { name: 'Seek in the recording' })).toHaveAttribute(
		'aria-valuetext',
		/of 0:05$/,
	);

	// Shown whole: the waveform's length, to the pixel columns the view is held to.
	const box = await strip.boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const pixelSeconds = async (): Promise<number> =>
		Number(await strip.getAttribute('data-pixel-seconds'));
	await expect
		.poll(
			async () =>
				Math.abs((await pixelSeconds()) * box.width - LATE_SOUND.length) <=
				2 * (await pixelSeconds()),
		)
		.toBe(true);

	// A press on the ruler there takes the element there, past what it stated.
	const from = Number(await strip.getAttribute('data-from'));
	const step = await pixelSeconds();
	await page.mouse.click(box.x + (target - from) / step, box.y + 9);
	await expect
		.poll(() => element.evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeGreaterThan(target - 2 * step);
	expect(
		Math.abs((await element.evaluate((el: HTMLMediaElement) => el.currentTime)) - target),
	).toBeLessThan(2 * step);
});

test('a press on the strip between the element’s metadata and its saying it can play stays where it was pressed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await refusePlay(page);
	// The element states its length and that it can play in one burst of queued events; on a loaded machine a press is
	// handled between them (measured in the browser suite). Here the element's first `canplay` is held from the page
	// (stopped on its way down, before the element's own listeners hear it) until the test lets it go, after a press.
	await page.addInitScript(() => {
		const held: HTMLMediaElement[] = [];
		document.addEventListener(
			'canplay',
			(event) => {
				const el = event.target as HTMLMediaElement;
				if (el.dataset['canplayHeld']) return;
				el.dataset['canplayHeld'] = 'yes';
				event.stopImmediatePropagation();
				held.push(el);
			},
			true,
		);
		(window as unknown as { releaseCanplay: () => void }).releaseCanplay = () => {
			for (const el of held.splice(0)) el.dispatchEvent(new Event('canplay'));
		};
	});
	await asRecording(page, 'audio');
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

	const viewer = player(page);
	const element = viewer.locator('audio');
	const strip = viewer.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await expect(element).toHaveAttribute('data-canplay-held', 'yes');

	// A press on the ruler at 20 s takes the playhead there.
	const box = await strip.boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const from = Number(await strip.getAttribute('data-from'));
	const step = Number(await strip.getAttribute('data-pixel-seconds'));
	const target = 20;
	await page.mouse.click(box.x + (target - from) / step, box.y + 9);
	await expect
		.poll(() => element.evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeGreaterThan(target - 2 * step);

	// The element says it can play: the playhead is still where it was pressed. A seek its handler made would be set by
	// the time the event is handled, so it is read at once.
	const after = await page.evaluate(() => {
		(window as unknown as { releaseCanplay: () => void }).releaseCanplay();
		return document.querySelector<HTMLMediaElement>('audio')?.currentTime ?? Number.NaN;
	});
	expect(Math.abs(after - target)).toBeLessThan(2 * step);
});

async function openLongRecording(
	page: Page,
	turns: readonly Turn[],
	query = '',
	short: ShortWaveform | 'silent' | null = null,
): Promise<{ strip: Locator; element: Locator }> {
	await asRecording(page, 'audio', {}, LONG_RECORDING.seconds, { diarization: 'turns' });
	await serveLongRecording(page, short);
	await serveTurns(page, turns);
	await page.goto(`/datasets/lake~acme%24letters${query}`);
	await open(page, /A letter from the harbour/);
	const viewer = player(page);
	const strip = viewer.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await viewer
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();
	await expect(strip.locator('[data-row="speakers"]')).toHaveAttribute(
		'data-spans',
		String(turns.length),
	);
	return { strip, element: viewer.locator('audio') };
}

/** The stretch the strip draws, in seconds, as it says it (`data-view`). */
async function shownView(strip: Locator): Promise<[number, number]> {
	const [from = 0, to = 0] = ((await strip.getAttribute('data-view')) ?? '').split('-').map(Number);
	return [from, to];
}

test('a three-hour recording’s strip at 2 h 59 min is the same picture after a scroll of 37 pixels, shifted by 37 pixels, and the same again scrolled back, at five zooms down to the closest, a sample 24 pixels wide; past two pixels a bucket the waveform is steps, each as wide as its bucket and ending where it does', async ({
	page,
	context,
}) => {
	// Five zooms, each read as pictures several times over.
	test.slow();
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// Twenty turns of half a second up to the playhead at 2 h 59 min, so the speakers lane has edges there: drawn each
	// from its own instance at the closer zooms, and as one block before them, which carries its bare count once it is
	// wide enough for it. None is at the playhead itself, which would be named over the lane while the strip has the
	// focus.
	const turns = Array.from({ length: 20 }, (_, i) => ({
		speaker_label: i % 2 === 0 ? 'Speaker A' : 'Speaker B',
		start: 10_729.5 + i * 0.5,
		end: 10_730 + i * 0.5,
	}));
	const { strip, element } = await openLongRecording(page, turns);
	// Every zoom below is about the playhead, so the strip has it before the first of them.
	await element.evaluate((el: HTMLMediaElement) => (el.currentTime = 10_740));
	await expect(player(page).getByTestId('clock')).toContainText('2:59:00');
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	// Everything under the ruler: the waveform, the spectrogram, the speakers and the segments, with the playhead across
	// them.
	const lanes = {
		x: Math.round(box.x),
		y: Math.round(box.y) + 18,
		width: Math.floor(box.width),
		height: Math.floor(box.height) - 18,
	};
	// The spectrogram lane's pitch scale is named at its left edge, over the canvas and fixed to it: a scroll moves the
	// picture under the names, never the names. Those pixels of the lane are left out of a comparison, and only those.
	const pitchNames = await strip
		.getByTestId('spectrogram-pitch')
		.evaluateAll((names) => names.map((name) => name.getBoundingClientRect().right));
	expect(pitchNames.length).toBeGreaterThan(0);
	const named = Math.ceil(Math.max(...pitchNames) - lanes.x) + 1;
	const inNames = (x: number, y: number): boolean => y >= 72 && y < 72 + 96 && x < named;
	/** The lane a row of `lanes` lies in: the waveform's first 72 pixels, then the spectrogram's 96. */
	const laneOf = (y: number): string =>
		y < 72 ? 'waveform' : y < 72 + 96 ? 'spectrogram' : 'lanes below the spectrogram';
	/** How many pixels of `b` differ from `a` moved `shift` pixels to the right, over the columns both hold (the pitch
	 *  scale's names left out), and where the first of them is, which a failure prints; with how many of the columns
	 *  compared carry any drawing at all, so an empty strip is not a pass. */
	const differing = (
		a: [number, number, number][],
		b: [number, number, number][],
		shift: number,
	): { differing: number; first: string | null; drawnColumns: number } => {
		let count = 0;
		let first: string | null = null;
		const drawn = new Set<number>();
		const ground = a[0] ?? [0, 0, 0];
		for (let y = 0; y < lanes.height; y += 1)
			for (let x = 0; x + shift < lanes.width; x += 1) {
				if (inNames(x, y) || inNames(x + shift, y)) continue;
				const from = a[y * lanes.width + x] ?? [0, 0, 0];
				const to = b[y * lanes.width + x + shift] ?? [0, 0, 0];
				if (from[0] !== to[0] || from[1] !== to[1] || from[2] !== to[2]) {
					count += 1;
					first ??= `${laneOf(y)} lane at (${x + shift}, ${y}) of the ${lanes.width}x${lanes.height} lanes box: rgb(${from.join(', ')}) became rgb(${to.join(', ')})`;
				}
				if (y < 72 && (from[0] !== ground[0] || from[1] !== ground[1] || from[2] !== ground[2]))
					drawn.add(x);
			}
		return { differing: count, first, drawnColumns: drawn.size };
	};
	const scroll = async (pixels: number): Promise<void> => {
		// Where the view begins, to the bit: at the closest zoom 37 pixels are half a millisecond.
		const before = await strip.getAttribute('data-from');
		await page.mouse.move(box.x + box.width / 2, box.y + 6);
		await page.mouse.wheel(pixels, 0);
		await expect(strip).not.toHaveAttribute('data-from', before ?? '');
	};

	/** With the waveform drawn as steps: how many neighbouring pixel columns of its lane differ, and how many of those
	 *  pairs lie inside a bucket, no bucket ending within a column of them, which a step as wide as its bucket and
	 *  ending where it does leaves at none. (Within a column: the strip's box starts on a fraction of a pixel here, so
	 *  the page's pixel columns are not the canvas's own.) The playhead's own columns are left out. */
	const stepEdges = async (
		picture: [number, number, number][],
	): Promise<{ edges: number; insideABucket: number; buckets: number }> => {
		const from = Number(await strip.getAttribute('data-from'));
		const pixelSeconds = Number(await strip.getAttribute('data-pixel-seconds'));
		const bucketSeconds = LONG_RECORDING.samplesPerBucket / LONG_RECORDING.sampleRate;
		const at = (x: number): number =>
			(from + (lanes.x - box.x + x + 0.5) * pixelSeconds) / bucketSeconds;
		const playhead = Math.round((10_740 - from) / pixelSeconds - (lanes.x - box.x));
		const column = (x: number): string =>
			Array.from({ length: 72 }, (_, y) => (picture[y * lanes.width + x] ?? []).join(',')).join(
				' ',
			);
		let edges = 0;
		let insideABucket = 0;
		const seen = new Set<number>();
		for (let x = 1; x < lanes.width; x += 1) {
			if (Math.abs(x - playhead) <= 3) continue;
			seen.add(Math.floor(at(x)));
			if (column(x - 1) === column(x)) continue;
			edges += 1;
			if (Math.floor(at(x - 2)) === Math.floor(at(x + 1))) insideABucket += 1;
		}
		return { edges, insideABucket, buckets: seen.size };
	};

	await strip.focus();
	// Zoomed about the playhead: six steps (a drawn bucket is some tens of buckets), four more (a few), six more (a
	// bucket near two pixels wide, where the waveform becomes steps), three more (steps some pixels wide), then as far
	// as the strip goes (a sample 24 pixels wide, a bucket of 90 samples wider than the strip).
	const zooms = [6, 4, 6, 3, 40];
	for (const [level, steps] of zooms.entries()) {
		for (let i = 0; i < steps; i += 1) await page.keyboard.press('+');
		// The playhead is by the recording's end, so by the strip's: once the view may go that far on, it leaves 100
		// pixels past it, and 37 pixels take no turn to the edge, where a block's count stands on what is left of it.
		if (level === 1) await scroll(100);
		await page.mouse.move(box.x + box.width / 2, box.y + 6);
		const [from, to] = await shownView(strip);
		expect(from < 10_740 && 10_740 <= to).toBe(true);
		let first: [number, number, number][] = [];
		// The view stands still once two reads of it are the same picture.
		await expect
			.poll(
				async () => {
					const before = first;
					first = await pixelsIn(page, lanes);
					return before.length > 0 && differing(before, first, 0).differing === 0;
				},
				{ message: `zoom level ${level}: two reads of the strip's lanes are the same picture` },
			)
			.toBe(true);
		expect(
			differing(first, first, 0).drawnColumns,
			`zoom level ${level}: columns of the waveform lane carrying a drawing, of ${lanes.width}`,
		).toBeGreaterThan(lanes.width / 4);
		// The twenty turns' block, some tens of pixels wide, says how many it stands for by the number alone.
		if (level === 1) await expect(strip.getByTestId('strip-block')).toHaveText(['20']);
		if (level >= 3) {
			// A bucket is several pixels wide: steps. The picture changes between two columns only where a bucket ends,
			// and at many of those ends (neighbouring buckets of this recording differ wherever somebody speaks).
			const { edges, insideABucket, buckets } = await stepEdges(first);
			expect(
				insideABucket,
				`zoom level ${level}: waveform columns that change inside a bucket, of ${edges} that change`,
			).toBe(0);
			if (level === 3) {
				expect(buckets, 'buckets across the waveform lane').toBeGreaterThan(20);
				expect(edges, `waveform columns that change, over ${buckets} buckets`).toBeGreaterThan(
					buckets / 4,
				);
			}
		}
		// Scrolled 37 pixels earlier, what was drawn stands 37 pixels to the right, pixel for pixel.
		await scroll(-37);
		await expect
			.poll(async () => differing(first, await pixelsIn(page, lanes), 37), {
				message: `zoom level ${level}: the lanes scrolled 37 pixels earlier, against the picture moved right`,
			})
			.toMatchObject({ differing: 0, first: null });
		// Scrolled back, the same view is the same picture: no edge moved between two draws of it.
		await scroll(37);
		await expect
			.poll(async () => differing(first, await pixelsIn(page, lanes), 0), {
				message: `zoom level ${level}: the lanes scrolled back, against the picture before the scroll`,
			})
			.toMatchObject({ differing: 0, first: null });
	}
	// The zoom stopped where a sample (a 3,000th of a second) is 24 pixels wide, however often it was asked, and says
	// it is the closest.
	await expect(strip).toHaveAttribute('data-closest', 'true');
	const sample =
		1 / LONG_RECORDING.sampleRate / Number(await strip.getAttribute('data-pixel-seconds'));
	expect(Math.abs(sample - 24)).toBeLessThan(0.5);
});

test('fifty thousand turns over three hours are drawn as blocks that name their count, a 20 ms turn alone is drawn and named under the pointer, a playing frame writes the playhead alone, and a press on a block zooms to it', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// Fifty thousand turns are slow to draw on the suite's software adapter, a few frames a second.
	test.slow();
	// Each frame a canvas draws takes its texture once: counted on the canvas, for the frames a playing strip draws.
	await page.addInitScript(() => {
		const take = GPUCanvasContext.prototype.getCurrentTexture;
		GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext) {
			if (this.canvas instanceof HTMLCanvasElement)
				this.canvas.dataset.frames = String(Number(this.canvas.dataset.frames ?? 0) + 1);
			return take.call(this);
		};
	});
	// Five runs of 10,000 turns with five minutes of nobody between two, then one turn of 20 ms, alone.
	const turns = crowdedTurns();
	const { strip } = await openLongRecording(page, turns, '?perf=1');
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	expect([from, Math.round(to)]).toEqual([0, LONG_RECORDING.seconds]);
	const xOf = (seconds: number): number => box.x + ((seconds - from) / (to - from)) * box.width;
	// The speakers' row lies under the ruler (18 px), the waveform (72 px) and the spectrogram (96 px), 16 px tall.
	const row = box.y + 18 + 72 + 96 + 8;

	// Each run is one block, which says how many turns it stands for.
	const blocks = strip.getByTestId('strip-block');
	await expect(blocks).toHaveText(Array(5).fill('10,000 turns'));

	// The lone turn is 0.003 of a pixel long, and is drawn: its pixel is not the empty lane's beside it.
	const lone = Math.floor(xOf(10_500.01));
	await expect
		.poll(async () => {
			const [at, beside] = [await pixelAt(page, lone, row), await pixelAt(page, lone - 12, row)];
			return (
				Math.abs(at[0] - beside[0]) + Math.abs(at[1] - beside[1]) + Math.abs(at[2] - beside[2])
			);
		})
		.toBeGreaterThan(60);
	// And it is the pointer's to take: named under it.
	await page.mouse.move(Math.round(xOf(10_500.01)), row);
	await expect(strip.getByTestId('strip-named')).toHaveText('Speaker C · 2:55:00.000–2:55:00.020');
	// A block is named under the pointer too, with its stretch.
	await page.mouse.move(xOf(2100 + 900), row);
	await expect(strip.getByTestId('strip-named')).toHaveText('10,000 turns · 35:00–1:05:00');
	await page.mouse.move(box.x + box.width / 2, box.y - 40);

	// A still view uploads nothing: two animation frames on, not one write.
	const idle = await canvasReading(page, 'time strip');
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	const idleStill = await canvasReading(page, 'time strip');
	expect(idleStill.phases.upload.totalCalls - idle.phases.upload.totalCalls).toBe(0);

	// Played with the view still: each frame writes the playhead's uniform and nothing else, whatever the lane holds:
	// one write a frame, of fewer bytes than one instance of the rows (36). Read between two moments of the playing, from 2 h 51 min, where nobody speaks and no segment begins
	// or ends (a segment the playhead enters is drawn selected, which is a write of its own).
	const transport = player(page).getByRole('group', { name: 'Playback' });
	await player(page)
		.locator('audio')
		.evaluate((el: HTMLMediaElement) => (el.currentTime = 10_300));
	const paused = (await canvasReading(page, 'time strip')).frames;
	await transport.getByRole('button', { name: 'Play', exact: true }).click();
	// However few frames a second the suite's adapter draws.
	const drawing = { timeout: 45_000 };
	await expect
		.poll(async () => (await canvasReading(page, 'time strip')).frames - paused, drawing)
		.toBeGreaterThan(3);
	const still = await canvasReading(page, 'time strip');
	await expect
		.poll(async () => (await canvasReading(page, 'time strip')).frames - still.frames, drawing)
		.toBeGreaterThan(5);
	const played = await canvasReading(page, 'time strip');
	// The strip draws on every frame the display shows while it plays: counted over ten of the page's animation
	// frames, beside the textures the strip's canvas took meanwhile. (A frame asked for from an animation-frame
	// callback of the strip's own lands a frame late, and the strip drew every other one.)
	const [shownFrames, stripFrames] = await strip.locator('canvas').evaluate(
		(canvas: HTMLCanvasElement) =>
			new Promise<[number, number]>((done) => {
				const taken = (): number => Number(canvas.dataset.frames ?? 0);
				let n = 0;
				let from = 0;
				const each = (): void => {
					if (n === 0) from = taken();
					n += 1;
					if (n <= 10) requestAnimationFrame(each);
					else done([n - 1, taken() - from]);
				};
				requestAnimationFrame(each);
			}),
	);
	expect(stripFrames).toBeGreaterThanOrEqual(shownFrames - 2);
	await transport.getByRole('button', { name: 'Pause' }).click();
	const frames = played.frames - still.frames;
	expect({
		calls: played.phases.upload.totalCalls - still.phases.upload.totalCalls,
		rebuilds: rebuildsOf(played) - rebuildsOf(still),
	}).toEqual({ calls: frames, rebuilds: 0 });
	expect((played.phases.upload.totalBytes - still.phases.upload.totalBytes) / frames).toBeLessThan(
		36,
	);

	// A press on the third block shows its own stretch, a twentieth of it clear on each side.
	await page.mouse.click(xOf(2 * 2100 + 900), row);
	await expect
		.poll(async () => (await shownView(strip)).map((t) => Math.round(t / 10) * 10))
		.toEqual([4110, 6090]);
	// Scrolled until the view's edge cuts it, the block is the same turns and says so.
	await page.mouse.move(box.x + box.width / 2, box.y + 6);
	const unscrolled = await canvasReading(page, 'time strip');
	await page.mouse.wheel(Math.round(box.width / 2), 0);
	await expect.poll(async () => (await shownView(strip))[0]).toBeGreaterThan(4500);
	await expect(blocks.first()).toHaveText('10,000 turns');
	// The scroll packed no row again and wrote far less than the rows the GPU holds (36 bytes a turn): the axis and
	// the few instances that stand for what this view shows too narrow to draw.
	const scrolled = await canvasReading(page, 'time strip');
	expect(rebuildsOf(scrolled) - rebuildsOf(unscrolled)).toBe(0);
	expect(scrolled.phases.upload.totalBytes - unscrolled.phases.upload.totalBytes).toBeLessThan(
		(turns.length * 36) / 100,
	);
	// The block fills the view, and a press on it comes closer all the same, about where it was made.
	const [left = 0, right = 0] = await shownView(strip);
	await page.mouse.click(box.x + box.width / 4, row);
	await expect
		.poll(async () => {
			const [start = 0, end = 0] = await shownView(strip);
			return [start > left && end < right, Math.round((right - left) / (end - start))];
		})
		.toEqual([true, 4]);
});

test('a waveform whose decode stopped after an hour and a half is shaded from there on, and the player says how much it covers', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// The three-hour recording, its waveform cut at the viewer's time bound after 5,400 s; one turn, in its first minute.
	const { strip } = await openLongRecording(
		page,
		[{ speaker_label: 'Speaker A', start: 0, end: 60 }],
		'',
		{ after: 5400, cut: 'time' },
	);
	await expect(player(page).getByTestId('wave-cut')).toHaveText(
		"The waveform covers 1:30:00 of 3:00:00: its read stopped at the viewer's time bound.",
	);
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	const xOf = (seconds: number): number =>
		Math.round(box.x + ((seconds - from) / (to - from)) * box.width);
	const apart = (a: number[], b: number[]): number =>
		Math.abs((a[0] ?? 0) - (b[0] ?? 0)) +
		Math.abs((a[1] ?? 0) - (b[1] ?? 0)) +
		Math.abs((a[2] ?? 0) - (b[2] ?? 0));
	// The waveform's lane lies under the ruler (18 px), 72 px tall; the speakers' row under the spectrogram holds nobody at two
	// hours, so it is the panel's own ground there. Four pixels into the lane is clear of its zero line.
	const lane = Math.round(box.y) + 18 + 4;
	const ground = Math.round(box.y) + 18 + 72 + 96 + 8;
	await expect
		.poll(async () =>
			apart(await pixelAt(page, xOf(7200), lane), await pixelAt(page, xOf(7200), ground)),
		)
		.toBeGreaterThan(12);
	// One shade from the cut to the recording's end, where a waveform would rise and fall.
	const shade = await pixelsIn(page, {
		x: xOf(5500),
		y: lane,
		width: xOf(10_700) - xOf(5500),
		height: 1,
	});
	expect(new Set(shade.map((pixel) => pixel.join(','))).size).toBe(1);

	// The zero line is one row of pixels, the same row in every column: over the shade, every column of the lane holds
	// the shade and that one row.
	const across = {
		x: xOf(5500),
		y: Math.round(box.y) + 18,
		width: xOf(10_700) - xOf(5500),
		height: 72,
	};
	const lanePixels = await pixelsIn(page, across);
	const shaded = (shade[0] ?? []).join(',');
	const rows = new Map<number, number>();
	for (let y = 0; y < across.height; y += 1)
		for (let x = 0; x < across.width; x += 1)
			if ((lanePixels[y * across.width + x] ?? []).join(',') !== shaded)
				rows.set(y, (rows.get(y) ?? 0) + 1);
	expect([...rows]).toEqual([[36, across.width]]);
});

test('sound that ends an hour and a half into a three-hour recording, its decode whole, is drawn as silence from there on: no shade of a cut read and no note', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// The answer of a film whose picture outlasts its sound: 5,400 s decoded of 10,800, and no `cut`.
	const { strip } = await openLongRecording(
		page,
		[{ speaker_label: 'Speaker A', start: 0, end: 60 }],
		'',
		{ after: 5400, cut: null },
	);
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	const xOf = (seconds: number): number =>
		Math.round(box.x + ((seconds - from) / (to - from)) * box.width);
	// Four pixels into the waveform's lane, clear of its zero line: sound before the end, and after it the panel's own
	// ground, as under the speakers' row where nobody speaks.
	const lane = Math.round(box.y) + 18 + 4;
	const ground = await pixelAt(page, xOf(7200), Math.round(box.y) + 18 + 72 + 96 + 8);
	const apart = (a: number[], b: number[]): number =>
		Math.abs((a[0] ?? 0) - (b[0] ?? 0)) +
		Math.abs((a[1] ?? 0) - (b[1] ?? 0)) +
		Math.abs((a[2] ?? 0) - (b[2] ?? 0));
	// The waveform is drawn: near its zero line, half an hour in, it is not the ground.
	await expect
		.poll(async () => apart(await pixelAt(page, xOf(1800), lane + 28), ground))
		.toBeGreaterThan(12);
	const after = await pixelsIn(page, {
		x: xOf(5500),
		y: lane,
		width: xOf(10_700) - xOf(5500),
		height: 1,
	});
	expect([...new Set(after.map((pixel) => pixel.join(',')))]).toEqual([ground.join(',')]);
	await expect(player(page).getByTestId('wave-cut')).toHaveCount(0);
});

test('at the closest zoom of a three-hour recording with no sound, whose strip counts microseconds, turns on either side of 2³² of them (71 min 35 s) are drawn where their times are, and move with a scroll by exactly its pixels', async ({
	page,
	context,
}) => {
	test.slow();
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// Media that holds no sound gives the strip no sample to count in, so it counts the player's microseconds, and
	// hands the GPU each time as two 32-bit words and the view's start with them. 2³² microseconds are 4,294.967296 s:
	// the first turn ends 0.3 ms under it, the second begins 0.7 ms over it, and a view that begins under it places
	// the second by a subtraction that borrows from the high word. The third, hours on, has a high word of 2 under a
	// view that begins there too. At this zoom (2³¹ pixel columns over the three hours) a microsecond is a fifth of a
	// pixel, and a 32-bit float near 2³² is exact to 512: a time made a float before the view's start is taken from
	// it lands up to a hundred pixels off.
	const turns = [
		{ speaker_label: 'Speaker A', start: 4294.96, end: 4294.967 },
		{ speaker_label: 'Speaker B', start: 4294.968, end: 4294.969 },
		{ speaker_label: 'Speaker A', start: 10_500, end: 10_500.001 },
	];
	const { strip, element } = await openLongRecording(page, turns, '', 'silent');
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	// A row of pixels through the speakers' lane, under the ruler (18 px), the waveform's lane (72) and the spectrogram's (96).
	const row = {
		x: Math.ceil(box.x),
		y: Math.round(box.y) + 18 + 72 + 96 + 8,
		width: Math.floor(box.width) - 1,
		height: 1,
	};
	// The lane's ground, read with the whole recording shown, where nobody speaks.
	const ground = (await pixelAt(page, Math.round(box.x + box.width * 0.6), row.y)).join(',');
	/** The stretches of the lane's row that are not its ground, as page pixel columns `[first, past the last]`, the
	 *  playhead's own columns left out; read once two reads agree. */
	const drawnRuns = async (playheadAt: number): Promise<[number, number][]> => {
		const read = async (): Promise<string> => {
			const from = Number(await strip.getAttribute('data-from'));
			const pixelSeconds = Number(await strip.getAttribute('data-pixel-seconds'));
			const playhead = box.x + (playheadAt - from) / pixelSeconds;
			const pixels = await pixelsIn(page, row);
			const runs: [number, number][] = [];
			for (let x = 0; x < row.width; x += 1) {
				const page_x = row.x + x;
				if (Math.abs(page_x - playhead) <= 3 || (pixels[x] ?? []).join(',') === ground) continue;
				const last = runs.at(-1);
				if (last && last[1] === page_x) last[1] = page_x + 1;
				else runs.push([page_x, page_x + 1]);
			}
			return JSON.stringify(runs);
		};
		let runs = await read();
		await expect
			.poll(async () => {
				const before = runs;
				runs = await read();
				return runs === before;
			})
			.toBe(true);
		return JSON.parse(runs) as [number, number][];
	};
	/** Where the stretch `[start, end]` of seconds lies on the page, from what the strip says it draws. */
	const placed = async (start: number, end: number): Promise<[number, number]> => {
		const from = Number(await strip.getAttribute('data-from'));
		const pixelSeconds = Number(await strip.getAttribute('data-pixel-seconds'));
		return [box.x + (start - from) / pixelSeconds, box.x + (end - from) / pixelSeconds];
	};
	// Within two pixels: the strip says where its view begins, and draws from the pixel column nearest it; and the
	// page's pixels straddle the canvas's, whose box begins on a fraction of one.
	const near = (drawn: number | undefined, at: number): boolean =>
		drawn !== undefined && Math.abs(drawn - at) <= 2;
	const scroll = async (pixels: number): Promise<void> => {
		const before = await strip.getAttribute('data-from');
		await page.mouse.move(box.x + box.width / 2, box.y + 6);
		await page.mouse.wheel(pixels, 0);
		await expect(strip).not.toHaveAttribute('data-from', before ?? '');
	};
	const zoomTo = async (seconds: number): Promise<void> => {
		await strip.focus();
		await page.keyboard.press('0');
		// Sought, and the page given two frames to hear of it: the strip zooms about the playhead it was told.
		await element.evaluate(
			(el: HTMLMediaElement, t) =>
				new Promise<void>((done) => {
					el.addEventListener(
						'seeked',
						() => requestAnimationFrame(() => requestAnimationFrame(() => done())),
						{ once: true },
					);
					el.currentTime = t;
				}),
			seconds,
		);
		for (let i = 0; i < 45; i += 1) await page.keyboard.press('+');
		await expect(strip).toHaveAttribute('data-closest', 'true');
		await page.mouse.move(box.x + box.width / 2, box.y + 6);
	};

	await zoomTo(4294.9676);
	const from = Number(await strip.getAttribute('data-from'));
	expect(4294.96 < from && from * 1e6 < 2 ** 32).toBe(true);
	// The first turn from the strip's left edge to its end, and the whole of the second.
	const both = await drawnRuns(4294.9676);
	expect(both).toHaveLength(2);
	const [, firstEnds] = await placed(4294.96, 4294.967);
	const [secondBegins, secondEnds] = await placed(4294.968, 4294.969);
	expect([
		both[0]?.[0],
		near(both[0]?.[1], firstEnds),
		near(both[1]?.[0], secondBegins),
		near(both[1]?.[1], secondEnds),
	]).toEqual([row.x, true, true, true]);
	// Scrolled 37 pixels later, the second stands exactly 37 pixels to the left, and the first's end with it.
	await scroll(37);
	const moved = await drawnRuns(4294.9676);
	expect([moved[0]?.[1], moved[1]]).toEqual([
		(both[0]?.[1] ?? 0) - 37,
		(both[1] ?? []).map((x) => x - 37),
	]);
	// Scrolled until the view begins past 2³² units: the second turn alone, every word's high part 1, still in place.
	const pixelSeconds = Number(await strip.getAttribute('data-pixel-seconds'));
	await scroll(Math.ceil((4294.9674 - from) / pixelSeconds) - 37);
	expect(Number(await strip.getAttribute('data-from')) * 1e6).toBeGreaterThan(2 ** 32);
	const second = await drawnRuns(4294.9676);
	expect(second).toHaveLength(1);
	const [begins, ends] = await placed(4294.968, 4294.969);
	expect([near(second[0]?.[0], begins), near(second[0]?.[1], ends)]).toEqual([true, true]);

	// Hours on, where every time's high word is 2.
	await zoomTo(10_500.0015);
	const third = await drawnRuns(10_500.0015);
	expect(third).toHaveLength(1);
	const [thirdBegins, thirdEnds] = await placed(10_500, 10_500.001);
	expect([near(third[0]?.[0], thirdBegins), near(third[0]?.[1], thirdEnds)]).toEqual([true, true]);
	await scroll(-37);
	expect(await drawnRuns(10_500.0015)).toEqual(third.map(([a, b]) => [a + 37, b + 37]));
});

// ── the spectrogram lane ──

/** The audio player's spectrogram lane: under the ruler (18 px) and the waveform (72 px), 96 px tall, a band a pixel. */
const SPECTROGRAM_TOP = 18 + 72;
const SPECTROGRAM_HEIGHT = 96;
/** Band `band`'s row of pixels, from the strip's top: the lowest band at the lane's foot. */
const bandRow = (band: number): number => SPECTROGRAM_TOP + SPECTROGRAM_HEIGHT - band - 1;

/** A recording of `plan`'s length whose spectrogram is `cell`'s, opened in the player and paused; `routes`, routed after
 *  the spectrogram's, answer before them. */
async function openSpectrogram(
	page: Page,
	plan: Plan,
	cell: (level: number, column: number, band: number) => number,
	query = '',
	routes: () => Promise<unknown> = async () => {},
): Promise<{ strip: Locator; asks: TileAsks }> {
	await asRecording(page, 'audio', {}, plan.seconds);
	const asks = await serveSpectrogram(page, plan, cell);
	await routes();
	await page.goto(`/datasets/lake~acme%24letters${query}`);
	await open(page, /A letter from the harbour/);
	const strip = player(page).getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await player(page)
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();
	return { strip, asks };
}

/** Twenty seconds at 16 kHz as `derive` hears them: a 1 kHz tone throughout, in band 33 (`workbench.derived_media`'s
 *  mel bands from 0 to 8 kHz; its suite measures it there), and a click at 10.0 s, which `derive`'s centred windows put
 *  in base columns 999 and 1000, bright from band 40 up. Every other cell near the floor. */
const TONE: Plan = { seconds: 20, sampleRate: 16_000, audio: true };
const toneCell = (level: number, column: number, band: number): number => {
	const first = column * 2 ** level;
	const clicked = first <= 1000 && first + 2 ** level > 999;
	if (clicked && band >= 40) return 230;
	return band === 33 ? 245 : 20;
};

/** Whether a pixel is the colour map's bright end, not its dark one nor the playhead's red. */
const bright = (pixel: readonly number[]): boolean => (pixel[1] ?? 0) > 150;

test('a 1 kHz tone is a bright band at its row, and a click at 10.0 s a line at 10.0 s within one time column', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	const { strip } = await openSpectrogram(page, TONE, toneCell);
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	const x = Math.round(box.x + ((5 - from) / (to - from)) * box.width);
	// The tone's row is bright, and the rows two bands either side of it are the colour map's dark end.
	await expect.poll(async () => bright(await pixelAt(page, x, box.y + bandRow(33)))).toBe(true);
	expect([
		bright(await pixelAt(page, x, box.y + bandRow(31))),
		bright(await pixelAt(page, x, box.y + bandRow(35))),
	]).toEqual([false, false]);

	// Close in on the click, a second or so either side, the playhead at 10.4 s out of its way.
	await player(page)
		.locator('audio')
		.evaluate((el: HTMLMediaElement) => (el.currentTime = 10.4));
	await strip.focus();
	for (let i = 0; i < 6; i += 1) await page.keyboard.press('+');
	await expect
		.poll(async () => (await shownView(strip))[1] - (await shownView(strip))[0])
		.toBeLessThan(3);
	const [start, end] = await shownView(strip);
	expect(start < 10 && end > 10.5).toBe(true);
	const pixelSeconds = Number(await strip.getAttribute('data-pixel-seconds'));
	const column = 0.01 / pixelSeconds;
	// A row of pixels through band 80, where only the click is bright: its run's middle is at 10.0 s.
	const row = await pixelsIn(page, {
		x: Math.round(box.x),
		y: Math.round(box.y + bandRow(80)),
		width: Math.floor(box.width),
		height: 1,
	});
	const lit = row.flatMap((pixel, i) => (bright(pixel) ? [i] : []));
	expect(lit.length).toBeGreaterThan(0);
	const middle = Math.round(box.x) + ((lit[0] ?? 0) + (lit.at(-1) ?? 0) + 1) / 2;
	const at = box.x + (10 - start) / pixelSeconds;
	expect(Math.abs(middle - at)).toBeLessThanOrEqual(column);
	// And it is a line: as long as two columns and their blend into the next, never more.
	expect(lit.length).toBeLessThanOrEqual(3 * column + 2);
});

test('a recording with no sound shows the spectrogram lane’s empty state, and asks for no tile', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// Media with no sound stream, as the viewer answers it: a waveform and a plan that both say so.
	const silent = Buffer.from(noSoundPeaks(TONE.seconds));
	const { strip, asks } = await openSpectrogram(
		page,
		{ ...TONE, audio: false },
		() => 0,
		'',
		() =>
			page.route(/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/peaks(\?.*)?$/, (route) =>
				route.fulfill({ body: silent, contentType: 'application/vnd.apache.arrow.stream' }),
			),
	);
	await expect(strip.getByTestId('wave-note')).toHaveText('This recording has no sound.');
	await expect(strip.getByTestId('spectrogram-note')).toHaveText('No sound, so no spectrogram.');
	await expect(player(page).getByTestId('spectrogram-look')).toHaveCount(0);
	expect(asks.asked).toEqual([]);
});

test('changing the spectrogram’s colour map and contrast redraws it from the tiles held, writing its look alone', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	const { strip, asks } = await openSpectrogram(page, TONE, toneCell, '?perf=1');
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	const x = Math.round(box.x + ((5 - from) / (to - from)) * box.width);
	const toneAt = (): Promise<[number, number, number]> => pixelAt(page, x, box.y + bandRow(33));
	await expect.poll(async () => bright(await toneAt())).toBe(true);
	const magma = await toneAt();
	const asked = asks.asked.length;
	const before = await canvasReading(page, 'time strip');

	await player(page).getByTestId('spectrogram-look').click();
	await page.getByLabel('Colour map').click();
	await page.getByRole('option', { name: 'Viridis' }).click();
	await expect.poll(async () => (await toneAt()).join(',')).not.toBe(magma.join(','));
	// The darkest level raised as far as it goes, 5 dB under full scale (the brightest pushed up to 0 dB with it): the
	// tone, 4 dB under full scale, is a fifth of the way up the map, no longer its bright end.
	const darkest = page.getByRole('slider', { name: 'Darkest level' });
	await darkest.focus();
	await page.keyboard.press('End');
	await expect.poll(async () => bright(await toneAt())).toBe(false);
	const after = await canvasReading(page, 'time strip');

	// Each change wrote the look's uniform, 16 bytes at the most, and no tile: none was read or uploaded again.
	const calls = after.phases.upload.totalCalls - before.phases.upload.totalCalls;
	expect(calls).toBeGreaterThan(0);
	expect(after.phases.upload.totalBytes - before.phases.upload.totalBytes).toBeLessThanOrEqual(
		16 * calls,
	);
	expect(asks.asked.length).toBe(asked);
});

test('a zoom into a long recording says the finer detail is being read until it has arrived', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	const { seconds, sampleRate } = LONG_RECORDING;
	const plan = { seconds, sampleRate, audio: true };
	const held: (() => void)[] = [];
	let hold = false;
	const { strip } = await openSpectrogram(
		page,
		plan,
		() => 40,
		'',
		() =>
			page.route(
				/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/spectrogram\/[^/?]*\/[^/?]*(\?.*)?$/,
				async (route) => {
					// Once the whole recording is drawn, a tile finer than the coarse levels (a decode of its stretch) is answered
					// only when the test lets it go: a decode that takes long. The coarse levels' are cut from what the viewer
					// keeps, answered at once.
					const level = Number(new URL(route.request().url()).pathname.split('/').at(-2));
					if (hold && level < coarseLevel(plan)) await new Promise<void>((done) => held.push(done));
					return route.fallback();
				},
			),
	);
	const reading = player(page).getByTestId('spectrogram-reading');
	await expect(strip.getByTestId('spectrogram-pitch')).not.toHaveCount(0);
	await expect(reading).toHaveCount(0);
	hold = true;
	await player(page)
		.locator('audio')
		.evaluate((el: HTMLMediaElement) => (el.currentTime = 60));
	await strip.focus();
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('+');
	await expect(reading).toHaveText('Reading finer detail…');
	// It is said when the tile is wanted, a moment before its request reaches the route.
	await expect.poll(() => held.length).toBeGreaterThan(0);
	hold = false;
	for (const done of held.splice(0)) done();
	await expect(reading).toHaveCount(0, { timeout: 15_000 });
});

test('scrolling a three-hour spectrogram over the tiles it holds uploads no tile and reads none', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// Speech-like cells, each its own: phrases of a few seconds with quiet between, louder in the low bands.
	const noise = (i: number): number => {
		let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
		x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
		return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32;
	};
	const { seconds, sampleRate } = LONG_RECORDING;
	await asRecording(page, 'audio', {}, seconds, { diarization: 'turns' });
	await serveLongRecording(page, null);
	await serveTurns(page, []);
	const asks = await serveSpectrogram(
		page,
		{ seconds, sampleRate, audio: true },
		(level, column, band) => {
			const base = column * 2 ** level;
			const loud = noise(Math.floor(base / 300)) < 0.25 ? 0 : 1;
			return Math.round(loud * (240 - band) * (0.6 + 0.4 * noise(base * 97 + band)));
		},
	);
	await page.goto('/datasets/lake~acme%24letters?perf=1');
	await open(page, /A letter from the harbour/);
	const strip = player(page).getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await player(page)
		.getByRole('group', { name: 'Playback' })
		.getByRole('button', { name: 'Pause' })
		.click();
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');

	// A minute or so around one minute in.
	await player(page)
		.locator('audio')
		.evaluate((el: HTMLMediaElement) => (el.currentTime = 60));
	await strip.focus();
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('+');
	await expect
		.poll(async () => (await shownView(strip))[1] - (await shownView(strip))[0])
		.toBeLessThan(90);
	await page.mouse.move(box.x + box.width / 2, box.y + 6);
	const sweep = async (): Promise<void> => {
		for (const step of [40, 40, 40, 40, 40, 40, 40, 40, -40, -40, -40, -40, -40, -40, -40, -40]) {
			const shown = await strip.getAttribute('data-from');
			await page.mouse.wheel(step, 0);
			await expect(strip).not.toHaveAttribute('data-from', shown ?? '');
		}
	};
	// Once over, so the tiles the stretch wants are read and held; then again, read.
	await sweep();
	// Until no tile has been asked for in half a second.
	let seen = -1;
	await expect
		.poll(
			() => {
				const now = asks.asked.length;
				const settled = now === seen;
				seen = now;
				return settled;
			},
			{ intervals: [500] },
		)
		.toBe(true);
	const asked = asks.asked.length;
	const before = await canvasReading(page, 'time strip');
	await sweep();
	const after = await canvasReading(page, 'time strip');
	const frames = after.frames - before.frames;
	const bytes = after.phases.upload.totalBytes - before.phases.upload.totalBytes;
	test.info().annotations.push({
		type: 'readings',
		description: JSON.stringify({
			frames,
			uploadCalls: after.phases.upload.totalCalls - before.phases.upload.totalCalls,
			uploadBytesPerFrame: bytes / Math.max(1, frames),
			cpuMs: after.cpuMs,
			tilesAsked: asked,
		}),
	});
	// No tile was read again, and none uploaded: each frame wrote the axis and the lane's place, far under one tile's
	// 393 KB.
	expect(frames).toBeGreaterThan(0);
	expect(asks.asked.length).toBe(asked);
	expect(bytes / frames).toBeLessThan(1024);

	// The same sweep with the lane hidden, for what the lane itself costs a frame (`docs/design/renderer.md` §5.2).
	await player(page).getByTestId('spectrogram-hide').click();
	await expect(strip.getByRole('button', { name: 'Show the spectrogram' })).toBeVisible();
	// The strip is shorter by the lane's fold, and the player's picture takes what it gave up.
	const folded = await strip.boundingBox();
	if (!folded) throw new Error('the strip is not laid out');
	await page.mouse.move(folded.x + folded.width / 2, folded.y + 6);
	const hiddenBefore = await canvasReading(page, 'time strip');
	await sweep();
	const hiddenAfter = await canvasReading(page, 'time strip');
	const hiddenFrames = hiddenAfter.frames - hiddenBefore.frames;
	test.info().annotations.push({
		type: 'readings without the lane',
		description: JSON.stringify({
			frames: hiddenFrames,
			uploadCalls: hiddenAfter.phases.upload.totalCalls - hiddenBefore.phases.upload.totalCalls,
			uploadBytesPerFrame:
				(hiddenAfter.phases.upload.totalBytes - hiddenBefore.phases.upload.totalBytes) /
				Math.max(1, hiddenFrames),
			cpuMs: hiddenAfter.cpuMs,
		}),
	});
	expect(hiddenFrames).toBeGreaterThan(0);
});

test('the lane names its pitch scale, and the pointer over it reads the time, the pitch and the level there', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	const { strip } = await openSpectrogram(page, TONE, toneCell);
	// From the foot to the top of 0 to 8 kHz on the mel scale, 1 kHz a third of the way up.
	await expect(strip.getByTestId('spectrogram-pitch')).toHaveText([
		'0 Hz',
		'1 kHz',
		'4 kHz',
		'8 kHz',
	]);
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const [from, to] = await shownView(strip);
	await expect
		.poll(async () => bright(await pixelAt(page, box.x + box.width / 2, box.y + bandRow(33))))
		.toBe(true);
	// Over the tone at 5 s: band 33, centred at 993 Hz, its cell of 245 four decibels under full scale.
	await page.mouse.move(box.x + ((5 - from) / (to - from)) * box.width, box.y + bandRow(33));
	await expect(strip.getByTestId('strip-named')).toHaveText(/^0:05(\.\d+)? · 993 Hz · -4 dB$/);
	await page.mouse.move(box.x + ((5 - from) / (to - from)) * box.width, box.y + bandRow(60));
	await expect(strip.getByTestId('strip-named')).toHaveText(/ · -92 dB$/);
});

test('a hidden spectrogram asks for no plan and no tile, and is shown again from its fold, as the person left it', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	let plans = 0;
	page.on('request', (request) => {
		if (new URL(request.url()).pathname.endsWith('/documents/spectrogram')) plans += 1;
	});
	const { strip, asks } = await openSpectrogram(page, TONE, toneCell);
	await expect(strip.getByTestId('spectrogram-pitch')).toHaveCount(4);
	// Viridis, whose darkest colour is a purple the strip draws nowhere else: what a lane given up would still paint.
	await player(page).getByTestId('spectrogram-look').click();
	await page.getByLabel('Colour map').click();
	await page.getByRole('option', { name: 'Viridis' }).click();
	await page.keyboard.press('Escape');
	await player(page).getByTestId('spectrogram-hide').click();
	await expect(strip.getByRole('button', { name: 'Show the spectrogram' })).toBeVisible();
	await expect(strip.getByTestId('spectrogram-pitch')).toHaveCount(0);
	// Where the lane was, now its fold, nothing of it is drawn: a row through the fold holds no viridis floor.
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	const floor = [68, 1, 84];
	const old = {
		x: Math.ceil(box.x),
		y: Math.round(box.y + SPECTROGRAM_TOP + 12),
		width: Math.floor(box.width) - 1,
		height: 1,
	};
	await expect
		.poll(async () =>
			(await pixelsIn(page, old)).some((pixel) =>
				floor.every((c, i) => Math.abs((pixel[i] ?? 0) - c) <= 12),
			),
		)
		.toBe(false);

	// Kept for the next page: the recording opens with its lane folded, and asks for none of it.
	const [readPlans, readTiles] = [plans, asks.asked.length];
	await page.reload();
	await open(page, /A letter from the harbour/);
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await expect(strip.getByRole('button', { name: 'Show the spectrogram' })).toBeVisible();
	expect([plans, asks.asked.length]).toEqual([readPlans, readTiles]);

	await strip.getByTestId('spectrogram-show').click();
	await expect(strip.getByTestId('spectrogram-pitch')).toHaveCount(4);
	await expect.poll(() => plans).toBe(readPlans + 1);
});

test('a tile that met a busy service is said under the strip, asked again after its wait, and the note goes when it is read', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/spectrogram\/0\/0(\?|$)/,
		'the test answers the first read of the tile 503',
	);
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	let refused = 0;
	const { strip } = await openSpectrogram(page, TONE, toneCell, '', () =>
		page.route(
			/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/spectrogram\/0\/0(\?.*)?$/,
			async (route) => {
				if (refused > 0) return route.fallback();
				refused += 1;
				return route.fulfill({
					status: 503,
					contentType: 'application/problem+json',
					body: JSON.stringify({
						title: 'Service Unavailable',
						status: 503,
						detail: 'derive is busy',
					}),
				});
			},
		),
	);
	const note = player(page).getByTestId('spectrogram-tiles-note');
	await expect(note).toHaveText('Part of the spectrogram could not be read: derive is busy');
	// Read again by itself once its wait has passed, and drawn: the note is gone (and the strip, laid out again
	// without it, measured after).
	await expect(note).toHaveCount(0, { timeout: 15_000 });
	const box = await strip.boundingBox();
	if (!box) throw new Error('the strip is not laid out');
	await expect
		.poll(async () => bright(await pixelAt(page, box.x + box.width / 2, box.y + bandRow(33))))
		.toBe(true);
});
