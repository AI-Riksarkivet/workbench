import { readFileSync } from 'node:fs';
import type { Locator, Page, Route } from '@playwright/test';
import { textContrast } from './contrast';
import { answerBytes, tableOf } from './arrow-answer';
import { png } from './png';
import { asRecording, serveFilm } from './recording';
import { expect, test, person, signIn, watchCsp } from './session';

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

/** A colour, not the grey of an empty stage: the picture is drawn. */
const coloured = ([r, g, b]: [number, number, number]): boolean =>
	Math.max(r, g, b) - Math.min(r, g, b) > 40;

test('a document’s pages are turned with the buttons and the keys, and each page’s own picture is drawn; a page turned away from while its picture is still on its way to the GPU never takes the stage', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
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
	await expect(stage).toHaveAttribute('data-renderer', 'webgpu');
	await expect(
		viewer.getByRole('img', { name: 'A letter from the harbour, page 1 of 2' }),
	).toBeVisible();
	await expect.poll(async () => coloured(await centreColour(page, stage))).toBe(true);
	const first = await centreColour(page, stage);

	await viewer.getByRole('button', { name: 'Next page' }).click();
	await expect(viewer.getByTestId('viewer-position')).toHaveText('Page 2 of 2');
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
	await page.route('**/api/viewer/api/signed-media', (route) =>
		route.request().method() === 'POST'
			? route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } })
			: route.continue(),
	);
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A map of the harbour/);

	const viewer = player(page);
	await expect(viewer.getByRole('alert')).toHaveText("This item's media could not be loaded.");
	await expect(viewer.getByRole('img')).toHaveCount(0);

	await page.unroute('**/api/viewer/api/signed-media');
	await viewer.getByRole('button', { name: 'Try again' }).click();
	await expect(viewer.getByRole('img', { name: 'A map of the harbour' })).toBeVisible();
	await expect(viewer.getByRole('alert')).toHaveCount(0);
});

for (const { kind, noun } of [
	{ kind: 'audio', noun: 'recording' },
	{ kind: 'video', noun: 'video' },
] as const) {
	test(`a ${noun} plays from the design system's transport: play, the keys, speed, mute, and its waveform and segments on the time strip`, async ({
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
		await viewer.getByRole('heading').click();
		await page.keyboard.press('Space');
		await expect(transport.getByRole('button', { name: 'Pause' })).toBeVisible();
		await page.keyboard.press('Space');
		await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

		await transport.getByRole('button', { name: /^Playback speed 1×/ }).click();
		expect(await element.evaluate((el: HTMLMediaElement) => el.playbackRate)).toBe(1.25);
		await transport.getByRole('button', { name: 'Mute' }).click();
		expect(await element.evaluate((el: HTMLMediaElement) => el.muted)).toBe(true);
		await expect(transport.getByRole('button', { name: 'Unmute' })).toBeVisible();
	});
}

test('an hour-long recording’s scrubber has the same thousand positions as a short one’s, and a press on its middle seeks to the middle', async ({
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
});

test('a diarized 85-minute video at the dock’s default size draws its picture a third of the panel wide or more, its speakers on the time strip, and its Speakers and Transcript views in a narrow column beside the picture that folds away', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Ada'));
	// A knowledge graph declared too, so the dock opens as it does for such a dataset: the player above the views. The
	// media is a real film whose header says 85 minutes, as long as the owner's recordings.
	await asRecording(page, 'video', {}, 30, { diarization: 'turns', graph: 'graph' });
	await serveFilm(page, 85 * 60);
	const turns = [
		{ turn_id: 0n, speaker_label: 'Speaker A', start: 0, end: 2.5 },
		{ turn_id: 1n, speaker_label: 'Speaker B', start: 2.5, end: 4 },
		{ turn_id: 2n, speaker_label: 'Speaker A', start: 4, end: 6 },
	];
	await page.route('**/api/viewer/api/diarization/*', (route) =>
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

	// The picture, as the stage draws it (its on-screen size, `data-picture`), is a third of the panel's width or more.
	const stage = viewer.getByTestId('viewer-media').getByTestId('image-stage');
	const pictureShare = async (): Promise<number> => {
		const [w] = ((await stage.getAttribute('data-picture')) ?? '0x0').split('x').map(Number);
		const panel = await viewer.getByTestId('viewer').boundingBox();
		return (w ?? 0) / (panel?.width ?? Infinity);
	};
	await expect.poll(pictureShare).toBeGreaterThanOrEqual(1 / 3);
	expect(coloured(await centreColour(page, stage))).toBe(true);

	// The player opens above the views, as the dock's default lays out a dataset with a time axis, in a panel too short
	// for the picture, the strip, the transport and the synced views in one column: the views take a column of their
	// own, as tall as the panel under its header, and nothing of the viewer is scrolled out of the panel.
	const views = viewer.getByRole('region', { name: 'Synced views' });
	const whole = viewer.getByTestId('viewer');
	await viewer.getByRole('button', { name: 'Speakers', exact: true }).click();
	await expect(viewer.getByRole('button', { name: /^Speaker B from / })).toBeVisible();
	expect(await whole.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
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
	await open(page, /A letter from the harbour/);
	await expect(player(page).getByRole('region', { name: 'Synced views' })).toHaveAttribute(
		'data-folded',
		'true',
	);
	await player(page).getByTestId('views-fold').click();
	await expect(views).toHaveAttribute('data-folded', 'false');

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
	await expect(strip.getByTestId('strip-named')).toHaveText('Speaker B · 0:03–0:04');
	await page.mouse.move(box.x + box.width / 2, box.y - 40);
	await strip.focus();
	await expect(strip.getByTestId('strip-speaking')).toHaveText('Speakers: Speaker B');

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
});

test('the transcript follows the playhead and a line seeks', async ({ page, context }) => {
	await signIn(context, person('Ada'));
	await asRecording(page, 'audio', {
		1: 'The harbour master counted twelve ships and wrote every name into the harbour ledger before nightfall.',
	});
	await page.goto('/datasets/lake~acme%24letters');
	await open(page, /A letter from the harbour/);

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

	// The current word reads at 4.5:1 or better, in light and in dark.
	expect(await textContrast(word)).toBeGreaterThanOrEqual(4.5);
	await page.emulateMedia({ colorScheme: 'dark' });
	await expect(page.locator('html')).toHaveClass(/dark/);
	expect(await textContrast(word)).toBeGreaterThanOrEqual(4.5);
});
