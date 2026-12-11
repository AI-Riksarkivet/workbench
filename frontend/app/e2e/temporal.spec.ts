import { readFileSync } from 'node:fs';
import type { Locator, Page, Request, Route } from '@playwright/test';
import { drawnPixels, pixelAt } from './canvas-pixels';
import { ipc } from './mock-annotations';
import { canvasReading } from './readings';
import { LATE_SOUND, serveFilm, serveLateSound } from './recording';
import { expect, test, person, signIn, watchCsp } from './session';

// The labeling canvas over a recording and a video: the demo's own, whose descriptor, parts, speakers, waveform and film
// the stand-in viewer answers as the real viewer recorded them (`seeded-answers.json`). One time strip carries the
// waveform, the speakers on one lane, the parts, the regions and, on a video, ONE objects lane (the selected track's
// keyframes, or every track's as ticks); the frame above it is the shared image stage, and the tracks are listed at the
// side, each with its own controls.

const strip = (page: Page) => page.getByTestId('time-strip');

/** The strip's own account of what it draws: each row's stretches and keyframes. */
async function rowSummary(page: Page, row: string): Promise<{ spans: number; markers: number }> {
	const item = strip(page).locator(`[data-row="${row}"]`);
	return {
		spans: Number(await item.getAttribute('data-spans')),
		markers: Number(await item.getAttribute('data-markers')),
	};
}

/** A point on the strip, by fraction of its width and pixels from its top. */
async function onStrip(page: Page, fx: number, y: number): Promise<{ x: number; y: number }> {
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	return { x: box.x + box.width * fx, y: box.y + y };
}

const saved = (page: Page, unit: string): Promise<Request> =>
	page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().includes(`/api/annotations/${unit}?`),
	);

test('a recording opens on its waveform, a dragged region takes a class from the keys and a transcription, and is saved and read back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const violations = await watchCsp(page);
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(
		'Labeling Intervju om hamnen 1952, 0:02–0:04',
	);
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'parts')).toEqual({ spans: 3, markers: 0 });
	expect((await rowSummary(page, 'speakers')).spans).toBeGreaterThanOrEqual(2);

	// The waveform lane is 144 px under an 18 px ruler, read once the view stands still on the item's own stretch: the
	// six-second recording's buckets are a millisecond each, so three seconds are well above the closest it is shown.
	await expect(strip(page)).toHaveAttribute('data-view', '1.50-4.50');
	const from = await onStrip(page, 0.3, 90);
	const to = await onStrip(page, 0.6, 90);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 5 });
	await page.mouse.up();
	await expect(page.getByTestId('class-picker')).toBeVisible();
	await page.keyboard.press('1');
	await expect(page.getByTestId('region-label')).toHaveText('question');
	await page.getByTestId('region-transcription').getByRole('textbox').fill('Berätta om hamnen.');
	// The rows' names stand in a gutter beside the axis, so no region drawn from the axis's left edge is under one.
	const name = await page
		.getByTestId('strip-gutter')
		.getByText('Regions', { exact: true })
		.boundingBox();
	const axis = await strip(page).boundingBox();
	expect(name && axis && name.width >= 30 && name.x + name.width <= axis.x).toBe(true);
	expect(await rowSummary(page, 'regions:0')).toEqual({ spans: 1, markers: 0 });

	const save = saved(page, 'c41f0e2a9b7d3e15/0/1');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		inserts: {
			shape_type: string;
			label: string;
			text: string;
			time_start: number;
			time_end: number;
		}[];
	};
	expect(body.inserts.map((r) => [r.shape_type, r.label, r.text])).toEqual([
		['segment', 'question', 'Berätta om hamnen.'],
	]);
	const [region] = body.inserts;
	// Its time is whole samples of the 8 kHz recording its dataset declares, more than 0.3 s of them; the base is the
	// item's, which the annotator stamps, so the canvas sends none.
	expect(region && Object.keys(region).filter((k) => k.startsWith('time_base'))).toEqual([]);
	expect(region && Number.isInteger(region.time_start) && Number.isInteger(region.time_end)).toBe(
		true,
	);
	expect(region && region.time_end - region.time_start).toBeGreaterThan(0.3 * 8000);
	await expect(page.getByTestId('task-panel')).toContainText('Every region has a class');

	await page.reload();
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('region-label')).toHaveText('question');
	expect(await violations()).toEqual([]);
});

test('a region is marked from the keys, its end nudged 10 ms and the nudge undone with Ctrl+Z, and saved as its times', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const canvas = page.getByRole('application', { name: /^Labeling canvas:/ });
	await canvas.focus();
	// A region marked from the keys: [ at the playhead, the playhead moved a second on, ] at its end.
	await page.keyboard.press('[');
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press(']');
	await expect(page.getByTestId('class-picker')).toBeVisible();
	await page.keyboard.press('2');
	await expect(page.getByTestId('region-label')).toHaveText('answer');
	const first = saved(page, 'c41f0e2a9b7d3e15/0/1');
	await page.keyboard.press('Control+s');
	const inserted = (await first).postDataJSON() as {
		inserts: { id: string; time_start: number; time_end: number }[];
	};
	const [made] = inserted.inserts;
	// A second of the 8 kHz recording, in samples.
	expect(made && Math.round((made.time_end - made.time_start) / 800) / 10).toBe(1);
	await expect(page.getByTestId('temporal-save')).toContainText('saved');

	// Its end, nudged 10 ms later from the keys, then undone; then later again.
	await page.getByTestId('region-label').waitFor();
	await page.keyboard.press('n');
	await page.keyboard.press('>');
	await page.keyboard.press('Control+z');
	await page.keyboard.press('>');
	const second = saved(page, 'c41f0e2a9b7d3e15/0/1');
	await page.keyboard.press('Control+s');
	const moved = (await second).postDataJSON() as {
		temporal: { id: string; time_end: number }[];
	};
	// 10 ms later: 80 samples at 8 kHz, to the sample, sent as the units alone.
	expect(
		moved.temporal.map((t) => [t.time_end - (made?.time_end ?? 0), Object.keys(t).length]),
	).toEqual([[80, 3]]);
});

test('a video’s box becomes a track, listed once by its class and number with its own controls; keyframed, stepped and put outside from visible buttons; the clock reads to the frame; and the playhead outlives a reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const frame = page.getByTestId('video-frame');
	await expect(frame.getByTestId('image-stage')).toHaveAttribute('data-renderer', 'webgpu');
	await expect(page.getByTestId('annotate-status')).toBeHidden();
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'parts')).toEqual({ spans: 2, markers: 0 });
	await expect(page.getByTestId('clock-frame')).toHaveText(/^frame \d+$/);

	// On a video the keys help states the rule and lists each key once, with its meaning there.
	await page.getByRole('button', { name: 'Canvas keys' }).click();
	const help = page.getByRole('dialog');
	await expect(help.getByTestId('keys-rule')).toContainText('move in time');
	await expect(help).toContainText('Step a frame back or on');
	await expect(help).not.toContainText('Move the cursor on the canvas');
	await page.keyboard.press('Escape');
	await expect(help).toBeHidden();

	const box = await frame.boundingBox();
	if (!box) throw new Error('the frame has no box');
	const at = (fx: number, fy: number) => ({
		x: box.x + box.width * fx,
		y: box.y + box.height * fy,
	});
	await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
	const a = at(0.3, 0.35);
	const b = at(0.45, 0.55);
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.press('2');
	const objects = strip(page).locator('[data-row="objects"]');
	await expect(objects).toHaveAttribute('data-markers', '1');
	// Each control has a name of its own: no other button's name contains the Select tool's.
	await expect(page.getByRole('button', { name: 'Select' })).toHaveCount(1);

	// A second on, the selected box moved makes a keyframe there, the frames between interpolated.
	await page.keyboard.press('v');
	// The time keys work wherever the focus is on the item, not only on the strip: here, nowhere in particular.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
	await page.keyboard.press('Shift+ArrowRight');
	await expect(page.getByTestId('clock')).toContainText('0:01.00');
	const c = at(0.375, 0.45);
	const d = at(0.55, 0.45);
	await page.mouse.move(c.x, c.y);
	await page.mouse.down();
	await page.mouse.move(d.x, d.y, { steps: 4 });
	await page.mouse.up();
	await expect(objects).toHaveAttribute('data-markers', '2');
	// T copies the box to the next frame as a keyframe and steps there.
	await page.keyboard.press('t');
	await expect(objects).toHaveAttribute('data-markers', '3');

	// One object, one entry, named by its class and number, with its controls; the time line keeps one objects lane.
	await page.keyboard.press('Escape');
	const list = page.getByTestId('annotation-list');
	await expect(list.getByTestId('track-number')).toHaveText(['1']);
	await expect(list.getByRole('button', { name: /^cart #1 .*keyframes/ })).toHaveCount(1);
	await expect(list.getByTestId('track-entry')).toHaveText(
		/^track · 3 keyframes · 0:00\.0–0:01\.\d$/,
	);
	for (const control of [
		'Keyframe cart #1 here',
		'cart #1 outside the picture here',
		'Hide cart #1',
		'Lock cart #1',
	])
		await expect(list.getByRole('button', { name: control, exact: true })).toBeVisible();
	await expect(page.getByTestId('shape-count')).toHaveText('1');
	await expect(page.getByTestId('layer-panel').getByText('1', { exact: true })).toBeVisible();

	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		inserts: {
			shape_type: string;
			label: string;
			group: string;
			time_start: number;
		}[];
	};
	// Each keyframe on its frame of the film, which its dataset declares at 25 a second: the first, the one a second
	// on, and the one T copied to the frame after it.
	expect(body.inserts.map((r) => [r.shape_type, r.label, r.time_start])).toEqual([
		['bbox', 'cart', 0],
		['bbox', 'cart', 25],
		['bbox', 'cart', 26],
	]);
	expect(new Set(body.inserts.map((r) => r.group)).size).toBe(1);
	// The save's answer is read back, which clears the selection: waited for, so the press below comes after it.
	await expect(page.getByTestId('temporal-save')).toContainText('saved');

	// The inspector names the track as the list does and lists its keyframes; a press goes to one, and the transport's
	// keyframe buttons step between them.
	await list.getByRole('button', { name: /^cart #1 .*keyframes/ }).click();
	await expect(page.getByTestId('detail-name')).toHaveText(/^cart #1 · track · 3 keyframes$/);
	await expect(page.getByTestId('detail-track')).toHaveText('cart #1');
	const keyframes = page.getByTestId('detail-keyframes').getByRole('button');
	await expect(keyframes).toHaveCount(3);
	await keyframes.first().click();
	await expect(page.getByTestId('clock')).toContainText('0:00.00');
	await page.getByRole('button', { name: 'Next keyframe', exact: true }).click();
	await expect(page.getByTestId('clock')).toContainText('0:01.00');

	const unfocus = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	// A locked track takes no edit from any control or key: Delete leaves its keyframe and says why.
	await page.getByRole('button', { name: 'Lock cart #1', exact: true }).click();
	await unfocus();
	await page.keyboard.press('Delete');
	await expect(page.getByText('cart #1 is locked: unlock it to change it.')).toBeVisible();
	await expect(keyframes).toHaveCount(3);
	await page.getByRole('button', { name: 'Unlock cart #1', exact: true }).click();

	// A frame past the last keyframe, the selection is the keyframe whose stretch holds the playhead (the last), not
	// the track's first: Delete removes that one, and the track keeps its start.
	await keyframes.last().click();
	await page.getByRole('button', { name: 'Next frame', exact: true }).click();
	await unfocus();
	await page.keyboard.press('Delete');
	await expect(list.getByTestId('track-entry')).toHaveText(
		/^track · 2 keyframes · 0:00\.0–0:01\.0$/,
	);
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Escape');
	await expect(list.getByTestId('track-entry')).toHaveText(/^track · 3 keyframes · /);
	await list.getByRole('button', { name: /^cart #1 .*keyframes/ }).click();

	// Outside the picture from its button, a frame on: said, the button turns to bring it back, and the keyframe list
	// marks it.
	await page.getByRole('button', { name: 'Next frame', exact: true }).click();
	await page.getByRole('button', { name: 'Next frame', exact: true }).click();
	await page.getByRole('button', { name: 'Outside the picture here', exact: true }).click();
	await expect(page.getByText(/^cart #1 leaves the picture at /)).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Back in the picture here', exact: true }),
	).toHaveAttribute('aria-pressed', 'true');
	await expect(keyframes.last()).toContainText('outside');

	// Saved, then reloaded: the playhead comes back to the frame it was on (the tab's session storage, per item).
	const kept = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	await kept;
	await expect(page.getByTestId('temporal-save')).toContainText('saved');
	const before = await page.getByTestId('clock-frame').textContent();
	await page.reload();
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('clock-frame')).toHaveText(before ?? '');
});

test('a video with 20 tracks and 50 boxes draws its picture and every box, keeps the picture’s size while a box is drawn, and keeps one objects lane', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// 20 tracks, their keyframes 50 boxes between them: each track at 0 s, 1 s and (every third) 2 s.
	const rows = Array.from({ length: 20 }, (_, track) =>
		[0, 1, 2].slice(0, track % 2 === 0 ? 3 : 2).map((t) => ({ track, t })),
	)
		.flat()
		.slice(0, 50)
		.map(({ track, t }, i) => ({
			id: `b${i}`,
			shape_type: 'bbox',
			x: 4 + (track % 5) * 60 + t * 4,
			y: 4 + Math.floor(track / 5) * 40,
			width: 40,
			height: 30,
			rotation: 0,
			polygon: [],
			time_start: t * 25,
			time_end: t * 25,
			time_base_num: 1,
			time_base_den: 25,
			text: '',
			parent_id: '',
			char_start: null,
			char_end: null,
			label: 'cart',
			status: 'accepted',
			source: 'human',
			reviewer: '',
			confidence: null,
			uncertainty: null,
			model_version: '',
			group: `trk-${track}`,
			metadata: '',
			links: '',
		}));
	expect(rows).toHaveLength(50);
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			// The film's rows, under the time base its dataset declares, as the annotator names it.
			body: Buffer.from(ipc(rows, [], { time_base: '1/25' })),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const stage = page.getByTestId('video-frame').getByTestId('image-stage');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('annotation-list').getByTestId('track-number')).toHaveCount(20);

	// The picture is drawn with its boxes: the stage's coloured pixels, read off a screenshot. pixi below 8.23 lost the
	// whole frame once a box's graphics went unbatched (about 13 boxes), and this read none.
	await expect.poll(() => drawnPixels(page, stage, { whole: true })).toBeGreaterThan(2000);

	// One objects lane, whatever the count: with none selected, every keyframe a tick on it.
	await expect(strip(page).locator('[data-row="objects"]')).toHaveAttribute('data-markers', '50');
	const canvas = await page.getByTestId('temporal-canvas').boundingBox();
	const timeline = await page.getByTestId('temporal-timeline').boundingBox();
	expect(canvas && timeline && timeline.height / canvas.height).toBeLessThanOrEqual(0.46);

	// A box drawn over the frame leaves the picture's size and place as they were.
	const picture = await stage.getAttribute('data-picture');
	const box = await stage.boundingBox();
	if (!box) throw new Error('the stage has no box');
	await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
	await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.75, { steps: 4 });
	await expect(stage).toHaveAttribute('data-picture', picture ?? '');
	await page.mouse.up();
	await page.keyboard.press('1');
	await expect(page.getByTestId('shape-count')).toHaveText('21');
	await expect(stage).toHaveAttribute('data-picture', picture ?? '');
	expect(await drawnPixels(page, stage, { whole: true })).toBeGreaterThan(2000);
});

/** The element that is a video's sound and clock: the hidden `<audio>` beside the app's own decoder (path A′). */
const film = (page: Page) => page.getByTestId('film-clock');

/** The `<video>` element of a video the app's decoder does not draw (`frames-approximate`). */
const elementFilm = (page: Page) => page.getByTestId('video-frame').locator('video');

/** The demo’s film made to keep the element’s path: the browser said to have no decoder for it (`#lib/media/video/film.ts`). */
async function onTheElementsPath(page: Page): Promise<void> {
	await page.addInitScript(() => {
		VideoDecoder.isConfigSupported = async (config) => ({ supported: false, config });
	});
}

/** Watch the frames the app draws of a film on path A′, from its suite hooks: how many so far, and the time of the one
 *  shown when a pointer was last pressed (read in the capture phase, so before the app's own handler of that press). */
async function watchDrawn(
	page: Page,
): Promise<() => Promise<{ frames: number; atPress: number | null }>> {
	await page.evaluate(() => {
		const films = (
			globalThis as unknown as {
				__workbenchFilms: () => { drawn: number[]; shown: { seconds: number } | null }[];
			}
		).__workbenchFilms;
		const seen = { from: films()[0]?.drawn.length ?? 0, atPress: null as number | null };
		Object.assign(window, { drawnSeen: seen });
		document.addEventListener(
			'pointerdown',
			() => (seen.atPress = films()[0]?.shown?.seconds ?? null),
			true,
		);
	});
	return () =>
		page.evaluate(() => {
			const films = (globalThis as unknown as { __workbenchFilms: () => { drawn: number[] }[] })
				.__workbenchFilms;
			const seen = (window as unknown as { drawnSeen: { from: number; atPress: number | null } })
				.drawnSeen;
			return { frames: (films()[0]?.drawn.length ?? 0) - seen.from, atPress: seen.atPress };
		});
}

/** Watch the frames the `<video>` element presents, from the page's own `requestVideoFrameCallback` loop beside the
 *  app's: how many so far, and the time of the one shown when a pointer was last pressed. */
async function watchPresented(
	page: Page,
): Promise<() => Promise<{ frames: number; atPress: number | null }>> {
	await elementFilm(page).evaluate((video: HTMLVideoElement) => {
		const seen = { frames: 0, shown: null as number | null, atPress: null as number | null };
		Object.assign(window, { presented: seen });
		const each = (_now: number, meta: VideoFrameCallbackMetadata): void => {
			seen.frames += 1;
			seen.shown = meta.mediaTime;
			video.requestVideoFrameCallback(each);
		};
		video.requestVideoFrameCallback(each);
		document.addEventListener('pointerdown', () => (seen.atPress = seen.shown), true);
	});
	return () =>
		page.evaluate(() => {
			const seen = (window as unknown as { presented: { frames: number; atPress: number | null } })
				.presented;
			return { frames: seen.frames, atPress: seen.atPress };
		});
}

/** A count the performance readout of one canvas carries, once it has stood still for two of its reads (it reads its
 *  meter four times a second). */
async function settledCount(readout: Locator, attribute: string): Promise<number> {
	let last = Number.NaN;
	await expect
		.poll(
			async () => {
				const said = await readout.getAttribute(attribute);
				if (said === null) throw new Error(`the readout carries no ${attribute}`);
				const now = Number(said);
				const still = now === last;
				last = now;
				return still;
			},
			{ intervals: [600] },
		)
		.toBe(true);
	return last;
}

test('a video playing in the labeling canvas when its link stops serving plays on from a link signed again, and still seeks', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		403,
		/\/api\/viewer\/api\/signed-media\//,
		'the test makes the video’s link stop serving',
	);
	await signIn(context, person('Annotator'));
	// The demo's film as the viewer served it. The clock element's first link serves the film's first 80 kB (which end
	// before its sixth second) and holds the rest back until the test says its life is over, then refuses it; every
	// later link serves the film whole.
	const recorded = JSON.parse(
		readFileSync(new URL('./seeded-answers.json', import.meta.url), 'utf8'),
	) as Record<string, { bytes?: string }>;
	const bytes = Buffer.from(recorded['/__media/f1a07c3e9d2b4e68']?.bytes ?? '', 'base64');
	let first: string | null = null;
	const links = new Set<string>();
	let expire = (): void => {};
	const expired = new Promise<void>((done) => (expire = done));
	await page.route('**/api/viewer/api/signed-media/*', async (route) => {
		const url = route.request().url();
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		// The element's reads alone: the app's decoder reads the film whole (its own renewal is `film.spec.ts`'s).
		if (!range || route.request().resourceType() !== 'media') return route.fallback();
		first ??= url;
		links.add(url);
		const from = Number(range[1]);
		if (url === first && from > 0) {
			await expired;
			return route.fulfill({ status: 403, json: { detail: 'the media URL expired' } });
		}
		const to = url === first ? Math.min(bytes.length, 81920) - 1 : bytes.length - 1;
		return route.fulfill({
			status: 206,
			body: bytes.subarray(from, to + 1),
			contentType: 'video/webm',
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${bytes.length}` },
		});
	});
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const canvas = page.getByTestId('temporal-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const time = () => film(page).evaluate((el: HTMLMediaElement) => el.currentTime);

	// It is asked to play, and waits on the rest of the film; then its link's life is over.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press(' ');
	await expect.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.paused)).toBe(false);
	expire();

	// A fresh link is signed, with nothing said, and the film plays on from it past what the first link served.
	await expect
		.poll(() =>
			film(page).evaluate((el: HTMLMediaElement, old) => (el.src !== old ? el.src : ''), first),
		)
		.toMatch(/\/api\/signed-media\//);
	await expect.poll(time, { timeout: 15_000 }).toBeGreaterThan(5.8);
	await expect(canvas.getByRole('alert')).toHaveCount(0);
	expect(links.size).toBe(2);

	// And it seeks: three seconds back, where the frame is read from the fresh link.
	await page.keyboard.press('Shift+ArrowLeft');
	await page.keyboard.press('Shift+ArrowLeft');
	await page.keyboard.press('Shift+ArrowLeft');
	await expect.poll(time).toBeLessThan(5);
	await expect
		.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.readyState))
		.toBeGreaterThanOrEqual(2);
	await expect(canvas.getByRole('alert')).toHaveCount(0);
});

test('a video whose link stops serving while no fresh link can be signed says it could not be played', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		403,
		/\/api\/viewer\/api\/signed-media\//,
		'the test makes the video’s link stop serving',
	);
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/signed-media/,
		'the test fails the signing of a fresh link with a 500',
	);
	await signIn(context, person('Annotator'));
	const recorded = JSON.parse(
		readFileSync(new URL('./seeded-answers.json', import.meta.url), 'utf8'),
	) as Record<string, { bytes?: string }>;
	const bytes = Buffer.from(recorded['/__media/f1a07c3e9d2b4e68']?.bytes ?? '', 'base64');
	// The link serves the film's first chunk; the rest is refused once the test says so, and from then on the viewer
	// signs nothing. The link the element holds is minutes from its expiry by the browser's clock all the while.
	let cut = (): void => {};
	const cutOff = new Promise<void>((done) => (cut = done));
	let signingFails = false;
	await page.route('**/api/viewer/api/signed-media/*', async (route) => {
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		// The clock element's reads alone: the app's decoder has read the film whole by then.
		if (!range || route.request().resourceType() !== 'media') return route.fallback();
		const from = Number(range[1]);
		if (from > 0) {
			await cutOff;
			return route.fulfill({ status: 403, json: { detail: 'the media URL expired' } });
		}
		const to = Math.min(bytes.length, 81920) - 1;
		return route.fulfill({
			status: 206,
			body: bytes.subarray(from, to + 1),
			contentType: 'video/webm',
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${bytes.length}` },
		});
	});
	await page.route('**/api/viewer/api/signed-media', (route) =>
		signingFails && route.request().method() === 'POST'
			? route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } })
			: route.fallback(),
	);
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const canvas = page.getByTestId('temporal-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	const held = await film(page).getAttribute('src');

	signingFails = true;
	cut();
	// Played, the clock element asks for the rest of the film, which its link no longer serves.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press(' ');
	await expect(canvas.getByRole('alert')).toHaveText('The video could not be played.');
	expect(await film(page).getAttribute('src')).toBe(held);
});

test('each frame a playing video presents is one render of the picture and no rebuild of the time strip', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1?project=films&perf=1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const readout = (canvas: string) =>
		page.locator(`[data-testid="perf-readout"][data-canvas="${canvas}"]`);
	const picture = readout('labeling canvas (video)');
	const line = readout('time strip');
	// The whole film on the strip, so playing never moves the view (a moved view is a rebuild of its own).
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('0');
	const presented = await watchDrawn(page);
	const before = {
		renders: await settledCount(picture, 'data-frames'),
		shapes: await settledCount(picture, 'data-rebuilds'),
		draws: await settledCount(line, 'data-frames'),
		rebuilds: await settledCount(line, 'data-rebuilds'),
		frames: (await presented()).frames,
	};

	await page.keyboard.press(' ');
	await expect.poll(async () => (await presented()).frames - before.frames).toBeGreaterThan(20);
	await page.keyboard.press(' ');
	await expect.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.paused)).toBe(true);

	const renders = (await settledCount(picture, 'data-frames')) - before.renders;
	const draws = (await settledCount(line, 'data-frames')) - before.draws;
	const rebuilds = (await settledCount(line, 'data-rebuilds')) - before.rebuilds;
	const frames = (await presented()).frames - before.frames;
	// The picture: one render a frame drawn (two more allowed for the frame in flight when the count began and the one
	// the pause lands on).
	expect(renders).toBeGreaterThan(20);
	expect(renders).toBeLessThanOrEqual(frames + 2);
	// The item has no track for the playhead to move, so its layer of shapes is not built again either.
	expect((await settledCount(picture, 'data-rebuilds')) - before.shapes).toBe(0);
	// The strip moved its playhead on those frames and built nothing again.
	expect(draws).toBeGreaterThan(20);
	expect(rebuilds).toBe(0);
});

test('the readout counts a strip’s layout and a pan’s mask pass inside a frame’s prepare, pixi’s render apart from its uploads and from the wait for the GPU, and a slow frame as a stall with the scripts behind it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// The next write of a buffer can be made slow, once, to make one frame that holds the main thread.
	await page.addInitScript(() => {
		const slow = window as unknown as { __slowWrites: number };
		slow.__slowWrites = 0;
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (this: GPUQueue, ...args: Parameters<typeof write>) {
			const until = performance.now() + slow.__slowWrites;
			slow.__slowWrites = 0;
			while (performance.now() < until);
			return write.apply(this, args);
		} as typeof write;
	});
	await page.goto('/projects/films/tasks/films-t1?project=films&perf=1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const PICTURE = 'labeling canvas (video)';

	// The strip's rows were packed before its first frame's callback: that work is in the frame's prepare.
	await expect
		.poll(async () => (await canvasReading(page, 'time strip')).phases?.done.ms?.count ?? 0)
		.toBeGreaterThan(0);
	const line = await canvasReading(page, 'time strip');
	expect(line.rebuilds).toBeGreaterThan(0);
	expect(line.phases.prepare.carriedMs?.count).toBeGreaterThanOrEqual(line.rebuilds ?? 0);

	// A zoom of the picture, step by step: each step's mask pass runs after the render the step made, and is counted
	// in the prepare of the next.
	const frame = await page.getByTestId('video-frame').boundingBox();
	if (!frame) throw new Error('the frame has no box');
	await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
	for (let step = 0; step < 4; step += 1) {
		await page.mouse.wheel(0, -120);
		await page.waitForTimeout(80);
	}
	await expect
		.poll(async () => (await canvasReading(page, PICTURE)).phases?.prepare.carriedMs?.count ?? 0)
		.toBeGreaterThan(0);
	const picture = await canvasReading(page, PICTURE);
	// pixi's render is its own phase beside the uploads, each of which is counted with its bytes; the wait for the GPU
	// is `done`, and no figure is named "render".
	expect(picture.phases.upload.totalCalls).toBeGreaterThan(0);
	expect(picture.phases.upload.totalBytes).toBeGreaterThan(0);
	expect(picture.phases.upload.calls?.max).toBeGreaterThan(0);
	expect(picture.phases.upload.bytes?.max).toBeGreaterThan(0);
	expect(picture.phases.done.ms?.count).toBeGreaterThan(0);
	expect(Object.keys(picture).filter((key) => /^(render(?!er$)|frameMs)/.test(key))).toEqual([]);

	// One upload made to take 80 ms inside pixi's render (a zoom step moves the stage, and pixi writes its uniforms as
	// it renders): the frame is a stall whose time is its upload's, not its encoding's or its prepare's, with what the
	// browser says ran in it.
	await page.evaluate(() => ((window as unknown as { __slowWrites: number }).__slowWrites = 80));
	await page.mouse.wheel(0, -120);
	const slowed = async () =>
		(await canvasReading(page, PICTURE)).stalls.recent.find((one) => one.uploadMs >= 60);
	// The browser reports the long animation frame behind it a moment after the frame itself.
	await expect.poll(async () => (await slowed())?.scripts?.length ?? 0).toBeGreaterThan(0);
	const stall = (await slowed())!;
	expect(stall.encodeMs + stall.prepareMs).toBeLessThan(stall.uploadMs / 2);
	expect(stall.cpuMs).toBeGreaterThan(1000 / 60);
	expect(stall.uploadCalls).toBeGreaterThan(0);
	expect(stall.scripts?.length).toBeGreaterThan(0);
	expect(stall.scripts?.some((script) => script.sourceURL !== '')).toBe(true);
});

test('a playing video’s frame is drawn by the image stage’s own renderer, and the labels’ layer drawn after it shows above it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// One box over the film's middle, on its first frame.
	const row = {
		id: 'b0',
		shape_type: 'bbox',
		x: 40,
		y: 30,
		width: 120,
		height: 80,
		rotation: 0,
		polygon: [],
		time_start: 0,
		time_end: 0,
		time_base_num: 1,
		time_base_den: 25,
		text: '',
		parent_id: '',
		char_start: null,
		char_end: null,
		label: 'cart',
		status: 'accepted',
		source: 'human',
		reviewer: '',
		confidence: null,
		uncertainty: null,
		model_version: '',
		group: 'trk-0',
		metadata: '',
		links: '',
	};
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			body: Buffer.from(ipc([row], [], { time_base: '1/25' })),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
	await page.goto('/projects/films/tasks/films-t1?project=films');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const stage = page.getByTestId('video-frame').getByTestId('image-stage');
	const labels = stage.getByTestId('image-stage-labels');
	const showLabels = (shown: boolean) =>
		labels.evaluate((el, on) => ((el as HTMLElement).style.visibility = on ? '' : 'hidden'), shown);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.mouse.move(0, 0);

	// On the box's frame: the labels' canvas draws the box over the picture, and hidden, leaves the frame as it was.
	await expect.poll(() => drawnPixels(page, stage, { whole: true })).toBeGreaterThan(2000);
	const withBox = await stage.screenshot();
	await showLabels(false);
	const without = await stage.screenshot();
	const differ = await page.evaluate(
		async ([a, b]) => {
			const read = async (bytes: readonly number[]) => {
				const bitmap = await createImageBitmap(
					new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
				);
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
				context.drawImage(bitmap, 0, 0);
				return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
			};
			const [x, y] = [await read(a), await read(b)];
			let n = 0;
			for (let i = 0; i < x.length; i += 4)
				if (Math.abs((x[i] ?? 0) - (y[i] ?? 0)) + Math.abs((x[i + 1] ?? 0) - (y[i + 1] ?? 0)) > 60)
					n += 1;
			return n;
		},
		[[...withBox], [...without]] as const,
	);
	expect(differ).toBeGreaterThan(100);

	// Playing, with the labels' canvas hidden: every frame is the stage's picture, drawn and changing.
	const presented = await watchDrawn(page);
	await page.keyboard.press(' ');
	await expect.poll(async () => (await presented()).frames).toBeGreaterThan(5);
	const first = await stage.screenshot();
	await expect.poll(() => drawnPixels(page, stage, { whole: true })).toBeGreaterThan(2000);
	await expect.poll(async () => Buffer.compare(await stage.screenshot(), first) !== 0).toBe(true);
	await page.keyboard.press(' ');
	await showLabels(true);
});

test('a press that starts a box while a video plays pauses it on the frame shown, and the box is saved on that frame', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const frame = page.getByTestId('video-frame');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const presented = await watchDrawn(page);
	const box = await frame.boundingBox();
	if (!box) throw new Error('the frame has no box');
	await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

	await page.keyboard.press(' ');
	await expect
		.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeGreaterThan(0.5);
	await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.35);
	await page.mouse.down();
	// At once: the film is six seconds long and would stop by itself at its end.
	await expect
		.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.paused), { timeout: 1500 })
		.toBe(true);
	const { atPress } = await presented();
	if (atPress === null) throw new Error('no frame was presented before the press');
	// The film would have played on under a slow drag.
	await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.55, { steps: 4 });
	await page.waitForTimeout(400);
	await page.mouse.up();
	await page.keyboard.press('2');
	await expect(strip(page).locator('[data-row="objects"]')).toHaveAttribute('data-markers', '1');

	// The frame drawn is the one the press was made on, and the element's clock is inside it.
	const shown = await page.evaluate(
		() =>
			(
				globalThis as unknown as { __workbenchFilms: () => { shown: { seconds: number } | null }[] }
			).__workbenchFilms()[0]?.shown?.seconds,
	);
	expect(shown).toBe(atPress);
	const held = await film(page).evaluate((el: HTMLMediaElement) => el.currentTime);
	expect(held - atPress).toBeGreaterThanOrEqual(0);
	expect(held - atPress).toBeLessThan(0.04);
	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		inserts: { shape_type: string; time_start: number }[];
	};
	expect(body.inserts.map((r) => r.shape_type)).toEqual(['bbox']);
	// The frame pressed on, by its number at the film's 25 frames a second.
	expect(body.inserts.map((r) => r.time_start)).toEqual([Math.round(atPress * 25)]);
});

test('on the element’s path, a frame the video presents after the press, before the seek that holds its frame has landed, does not move the box off the frame pressed on', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// On the element's path, the one where the playhead follows the frames a `<video>` presents.
	await onTheElementsPath(page);
	// The race a quick press and release can lose, made to happen: a frame callback the browser had already queued
	// arrives after the press paused the film, and the seek back into the frame pressed on lands late. The page's
	// frame callbacks are wrapped so the test can deliver one more frame to whoever waits for the next, and a seek the
	// page makes while `slow` is on lands two seconds later.
	await page.addInitScript(() => {
		type Callback = (now: number, meta: VideoFrameCallbackMetadata) => void;
		const waiting = new Set<{ call: Callback; done: boolean }>();
		// `held`: from the late frame until the slow seek lands, the browser's own frames wait, so the late one is the
		// last word on the playhead until then.
		const race = { slow: false, held: false, last: null as VideoFrameCallbackMetadata | null };
		const request = HTMLVideoElement.prototype.requestVideoFrameCallback;
		HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback: Callback) {
			const entry = { call: callback, done: false };
			waiting.add(entry);
			const fire = (now: number, meta: VideoFrameCallbackMetadata): void => {
				if (race.held && !entry.done) {
					request.call(this, fire);
					return;
				}
				race.last = meta;
				waiting.delete(entry);
				if (!entry.done) callback(now, meta);
			};
			return request.call(this, fire);
		};
		const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
		Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
			...time,
			set(this: HTMLMediaElement, value: number) {
				if (!race.slow) return time?.set?.call(this, value);
				setTimeout(() => {
					race.slow = false;
					race.held = false;
					time?.set?.call(this, value);
				}, 2000);
			},
		});
		// Once the canvas has handled the press (which it keeps from every later listener, so this one listens before
		// it and acts in the next task): the frame after the one shown arrives.
		const lateFrame = (): void => {
			const last = race.last;
			if (!race.slow || last === null) return;
			const late = {
				...last,
				mediaTime: last.mediaTime + 0.04,
				presentedFrames: last.presentedFrames + 1,
			};
			// A copy: each callback asks for the next frame, which joins `waiting` as it is walked.
			for (const entry of Array.from(waiting)) {
				entry.done = true;
				waiting.delete(entry);
				entry.call(performance.now(), late);
			}
			race.held = true;
		};
		document.addEventListener('pointerdown', () => setTimeout(lateFrame, 0), true);
		Object.assign(window, { race });
	});
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const frame = page.getByTestId('video-frame');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const presented = await watchPresented(page);
	const box = await frame.boundingBox();
	if (!box) throw new Error('the frame has no box');
	await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

	await page.keyboard.press(' ');
	await expect
		.poll(() => elementFilm(page).evaluate((el: HTMLVideoElement) => el.currentTime))
		.toBeGreaterThan(0.5);
	await page.evaluate(() => ((window as unknown as { race: { slow: boolean } }).race.slow = true));
	// Pressed and let go at once, inside the picture.
	await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.35);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.55);
	await page.mouse.up();
	const { atPress } = await presented();
	if (atPress === null) throw new Error('no frame was presented before the press');
	await page.keyboard.press('2');
	await expect(page.getByTestId('shape-count')).toHaveText('1');

	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as { inserts: { time_start: number }[] };
	// The box's frame against the frame its press was made on: the late frame was the next one, 40 ms on.
	expect(body.inserts.map((r) => r.time_start - Math.round(atPress * 25))).toEqual([0]);
	// And once the seek has landed the film stands on that frame, where the box is drawn.
	await expect
		.poll(() =>
			elementFilm(page).evaluate(
				(el: HTMLVideoElement, at) => Math.abs(el.currentTime - at) < 0.01,
				atPress,
			),
		)
		.toBe(true);
	await expect(strip(page).locator('[data-row="objects"]')).toHaveAttribute('data-markers', '1');
});

test('a video’s item holding a track, left while it opens, as it is drawn and once it is ready, is put away with no error', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// One track of two keyframes, so the canvas has a track to stop drawing when it is put away.
	const rows = [0, 1].map((t) => ({
		id: `k${t}`,
		shape_type: 'bbox',
		x: 20 + t * 10,
		y: 20,
		width: 40,
		height: 30,
		rotation: 0,
		polygon: [],
		time_start: t * 25,
		time_end: t * 25,
		time_base_num: 1,
		time_base_den: 25,
		text: '',
		parent_id: '',
		char_start: null,
		char_end: null,
		label: 'cart',
		status: 'accepted',
		source: 'human',
		reviewer: '',
		confidence: null,
		uncertainty: null,
		model_version: '',
		group: 'trk-0',
		metadata: '',
		links: '',
	}));
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			// The film's rows, under the time base its dataset declares, as the annotator names it.
			body: Buffer.from(ipc(rows, [], { time_base: '1/25' })),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
	await page.goto('/projects/films?project=films');
	const item = page.locator('a[href*="/tasks/films-t1"]').first();
	const frame = page.getByTestId('video-frame');
	// Each stage of the opening the canvas can be left at: the page shown, the frame's stage made, and the track drawn
	// at the playhead. The suite fails the test on any error the page throws while it puts the canvas away.
	const stages: (() => Promise<void>)[] = [
		() => expect(frame).toBeVisible(),
		() => expect(frame.getByTestId('image-stage')).toHaveAttribute('data-renderer', 'webgpu'),
		() => expect(page.getByTestId('annotation-list').getByTestId('track-number')).toHaveCount(1),
	];
	for (const reached of stages) {
		await item.click();
		await reached();
		await page.goBack();
		await expect(item).toBeVisible();
	}
	await expect(frame).toHaveCount(0);
});

/** A label row as the annotator serves one, with `over` its own values. */
const labelRow = (over: Record<string, unknown>): Record<string, unknown> => ({
	shape_type: 'bbox',
	x: 0,
	y: 0,
	width: 0,
	height: 0,
	rotation: 0,
	polygon: [],
	time_start: 0,
	time_end: 0,
	time_base_num: 1,
	time_base_den: 25,
	text: '',
	parent_id: '',
	char_start: null,
	char_end: null,
	label: '',
	status: 'accepted',
	source: 'human',
	reviewer: '',
	confidence: null,
	uncertainty: null,
	model_version: '',
	group: '',
	metadata: '',
	links: '',
	...over,
});

/** The task's labels are `rows`, under the time base `base`, as the annotator names it. */
async function serveLabels(
	page: Page,
	rows: Record<string, unknown>[],
	base: string,
): Promise<void> {
	const body = Buffer.from(ipc(rows as Parameters<typeof ipc>[0], [], { time_base: base }));
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			body,
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
}

test('a region chosen in the list is drawn selected on the strip from one write of the axis, no row uploaded again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// One region of the 8 kHz recording, from 2.5 s to 3.5 s.
	await serveLabels(
		page,
		[
			labelRow({
				id: 'r1',
				shape_type: 'segment',
				label: 'question',
				time_start: 20_000,
				time_end: 28_000,
				time_base_den: 8000,
			}),
		],
		'1/8000',
	);
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds&perf=1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'regions:0')).toEqual({ spans: 1, markers: 0 });
	const [from = 0, to = 0] = ((await strip(page).getAttribute('data-view')) ?? '')
		.split('-')
		.map(Number);
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	// The region's upper side, at its middle: the regions' lane lies under the ruler (18 px), the waveform (144), the
	// speakers (16) and the parts (22), and a region is drawn from 2 px under its lane's top.
	const side = {
		x: box.x + ((3 - from) / (to - from)) * box.width,
		y: box.y + 18 + 144 + 16 + 22 + 2,
	};
	const far = (a: number[], b: number[]): number =>
		Math.abs((a[0] ?? 0) - (b[0] ?? 0)) +
		Math.abs((a[1] ?? 0) - (b[1] ?? 0)) +
		Math.abs((a[2] ?? 0) - (b[2] ?? 0));
	let plain: [number, number, number] = [0, 0, 0];
	// Drawn, and still: the same colour twice.
	await expect
		.poll(async () => {
			const before = plain;
			plain = await pixelAt(page, side.x, side.y);
			return far(before, plain);
		})
		.toBe(0);
	const before = await canvasReading(page, 'time strip');

	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /question/ })
		.click();
	await expect
		.poll(async () => far(await pixelAt(page, side.x, side.y), plain))
		.toBeGreaterThan(60);
	const after = await canvasReading(page, 'time strip');
	// One write, the axis uniform, which names what is selected; the rows the GPU holds were neither packed nor
	// written again (theirs would be a second write).
	expect({
		calls: after.phases.upload.totalCalls - before.phases.upload.totalCalls,
		rebuilds: (after.rebuilds ?? 0) - (before.rebuilds ?? 0),
	}).toEqual({ calls: 1, rebuilds: 0 });
});

test('the toolbar zooms in to where a sample is 24 pixels wide and then says it is the closest zoom; there two regions of two samples each stand apart, N brings the next region into view at that zoom, and an edge dragged by one sample’s width is saved one sample on', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const region = (id: string, label: string, start: number, end: number) =>
		labelRow({
			id,
			shape_type: 'segment',
			label,
			time_start: start,
			time_end: end,
			time_base_den: 8000,
		});
	// On the 8 kHz recording: two regions of two samples each, two samples apart, at 1 s; one of a second at 2.5 s;
	// one of two samples, alone, at 5 s.
	await serveLabels(
		page,
		[
			region('r1', 'question', 8000, 8002),
			region('r2', 'answer', 8004, 8006),
			region('r3', 'pause', 20_000, 28_000),
			region('r4', 'noise', 40_000, 40_002),
		],
		'1/8000',
	);
	// The suite's annotator holds none of these rows, so the save of one is answered here: what the canvas sent is
	// what this reads.
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'POST') return route.fallback();
		await route.fulfill({ json: { saved: 1, version: 1 } });
	});
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	/** The stretch drawn, as the strip says it to the bit: where it begins and the seconds a pixel lasts. */
	const drawn = async (): Promise<{ from: number; pixelSeconds: number }> => ({
		from: Number(await strip(page).getAttribute('data-from')),
		pixelSeconds: Number(await strip(page).getAttribute('data-pixel-seconds')),
	});
	const xOf = async (sample: number): Promise<number> => {
		const { from, pixelSeconds } = await drawn();
		return box.x + (sample / 8000 - from) / pixelSeconds;
	};
	// The regions' lane lies under the ruler (18 px), the waveform (144), the speakers (16) and the parts (22).
	const lane = box.y + 18 + 144 + 16 + 22 + 12;
	// The line over the strip names the selected region by its stretch and its class.
	const selected = page.getByTestId('temporal-status');

	// The whole recording shown, the two-sample region at 5 s is a twentieth of a pixel long, and still the pointer's.
	await strip(page).focus();
	await page.keyboard.press('0');
	await expect.poll(async () => (await drawn()).pixelSeconds * box.width).toBeGreaterThan(5.9);
	await page.mouse.click(Math.round(await xOf(40_001)), lane);
	await expect(selected).toContainText('· noise');
	await expect(strip(page).locator('[data-row="regions:0"]')).toHaveAttribute('data-merged', '2');

	// The playhead put between the two regions at 1 s, then zoomed in from the toolbar until its control says this is
	// the closest zoom: a sample is 24 pixels wide. Pressed again, the view stays exactly where it is.
	await page.locator('audio').evaluate((el: HTMLMediaElement) => (el.currentTime = 8003 / 8000));
	const zoomIn = page.getByTestId('temporal-zoom-in');
	await expect(zoomIn).toHaveAccessibleName('Zoom in on the time line');
	for (let i = 0; i < 40 && (await zoomIn.getAttribute('aria-disabled')) !== 'true'; i += 1)
		await zoomIn.click();
	await expect(zoomIn).toHaveAttribute('aria-disabled', 'true');
	await expect(zoomIn).toHaveAccessibleName('Zoom in on the time line: this is the closest zoom');
	await expect(zoomIn).toHaveAttribute('title', 'This is the closest zoom');
	await expect(strip(page)).toHaveAttribute('data-closest', 'true');
	const close = await drawn();
	expect(Math.abs(1 / 8000 / close.pixelSeconds - 24)).toBeLessThan(0.5);
	// (Forced: the control says it is disabled, so a person's press is not expected to do anything.)
	await zoomIn.click({ force: true });
	await page.keyboard.press('+');
	expect(await drawn()).toEqual(close);

	// The two regions at 1 s are 48 pixels each and stand apart: no block, and each is taken by a press on it.
	await expect(strip(page).locator('[data-row="regions:0"]')).toHaveAttribute('data-merged', '0');
	await page.mouse.click(Math.round(await xOf(8005)), lane);
	await expect(selected).toContainText('· answer');
	await page.mouse.click(Math.round(await xOf(8001)), lane);
	await expect(selected).toContainText('· question');
	// Its times are read to what tells two samples apart.
	await expect(selected).toContainText('Region 0:01.0000–');

	// N goes on from the second to the next region, which begins at 2.5 s, far outside this view: the view moves to
	// show it and stays as close. P comes back the same way.
	await page.mouse.click(Math.round(await xOf(8005)), lane);
	await expect(selected).toContainText('· answer');
	await page.keyboard.press('n');
	await expect(selected).toContainText('· pause');
	const holds = async (seconds: number): Promise<boolean> => {
		const { from, pixelSeconds } = await drawn();
		return from <= seconds && seconds <= from + box.width * pixelSeconds;
	};
	await expect.poll(() => holds(2.5)).toBe(true);
	await expect(strip(page)).toHaveAttribute('data-closest', 'true');
	await page.keyboard.press('p');
	await expect(selected).toContainText('· answer');
	await expect.poll(() => holds(8006 / 8000)).toBe(true);

	// The end of the second, dragged later by the width of one sample, is saved exactly one sample on.
	const end = await xOf(8006);
	const sampleWide = 1 / 8000 / (await drawn()).pixelSeconds;
	await page.mouse.move(end - 3, lane);
	await page.mouse.down();
	await page.mouse.move(end - 3 + sampleWide, lane, { steps: 6 });
	await page.mouse.up();
	const save = saved(page, 'c41f0e2a9b7d3e15/0/1');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		temporal: { id: string; time_start: number; time_end: number }[];
	};
	expect(body.temporal.map((t) => [t.id, t.time_start, t.time_end])).toEqual([['r2', 8004, 8007]]);
	await expect(page.getByTestId('temporal-save')).toContainText('saved');
});

test('a recording whose own length the element has not read yet is zoomed, stepped through with N and shown whole on the length its waveform states', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveLabels(
		page,
		[
			labelRow({
				id: 'r1',
				shape_type: 'segment',
				label: 'pause',
				time_start: 20_000,
				time_end: 28_000,
				time_base_den: 8000,
			}),
		],
		'1/8000',
	);
	// The media's bytes never come, so the element states no length; the waveform's answer states the six seconds.
	const held: Route[] = [];
	await page.route('**/api/viewer/api/signed-media/*', (route) => {
		held.push(route);
	});
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const drawn = async (): Promise<{ from: number; across: number }> => {
		const from = Number(await strip(page).getAttribute('data-from'));
		return {
			from,
			across: Number(await strip(page).getAttribute('data-pixel-seconds')) * box.width,
		};
	};
	await expect.poll(async () => (await drawn()).across).toBeCloseTo(6, 1);
	expect(await page.locator('audio').evaluate((el: HTMLMediaElement) => el.duration)).toBeNaN();

	// Zoomed in eight steps about the playhead at 0: a quarter of a second from 0.
	await strip(page).focus();
	for (let i = 0; i < 8; i += 1) await page.keyboard.press('+');
	const close = await drawn();
	expect([close.from, close.across < 0.3]).toEqual([0, true]);
	// N takes the region at 2.5 s: the view moves to hold it, as close as it was.
	await page.keyboard.press('n');
	await expect(page.getByTestId('temporal-status')).toContainText('· pause');
	await expect
		.poll(async () => {
			const now = await drawn();
			return (
				now.from <= 2.5 &&
				2.5 <= now.from + now.across &&
				Math.abs(now.across - close.across) < 1e-6
			);
		})
		.toBe(true);
	// The toolbar's whole-recording control shows the six seconds again.
	await page.getByRole('button', { name: 'Show the whole time line' }).click();
	await expect.poll(async () => (await drawn()).across).toBeCloseTo(6, 1);
	expect((await drawn()).from).toBe(0);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	for (const route of held) await route.abort().catch(() => undefined);
});

test('a recording that states less than it plays opens on its part’s whole stretch though its waveform comes after the element’s metadata, is spanned whole on the waveform’s length, steps with N to a region past what its element states, and a region’s end dragged there is saved there', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const region = (id: string, label: string, start: number, end: number) =>
		labelRow({
			id,
			shape_type: 'segment',
			label,
			time_start: start,
			time_end: end,
			time_base_den: 8000,
		});
	// On the 8 kHz recording: one region from 1 s to 2 s, one from 4.6 s to 4.8 s.
	await serveLabels(
		page,
		[region('r1', 'pause', 8000, 16_000), region('r2', 'noise', 36_800, 38_400)],
		'1/8000',
	);
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'POST') return route.fallback();
		await route.fulfill({ json: { saved: 1, version: 1 } });
	});
	// The waveform is answered once the element has read its metadata, stating its 3.03 s.
	let answer = (): void => {};
	await serveLateSound(page, new Promise<void>((done) => (answer = done)));
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	const audio = page.locator('audio');
	const stated = (): Promise<number> => audio.evaluate((el: HTMLMediaElement) => el.duration);
	await expect.poll(stated).toBeGreaterThan(3);
	answer();
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	// The item is 2 s to 4 s: the view opens on it with half a second either side, the end past the 3.03 s the element
	// stated when its metadata was read.
	await expect(strip(page)).toHaveAttribute('data-view', '1.50-4.50');
	// Nothing plays it, so the element has read only what the seek to the part's start needed: still short of 4.6 s.
	expect(await stated()).toBeLessThan(4.4);

	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const drawn = async (): Promise<{ from: number; pixelSeconds: number }> => ({
		from: Number(await strip(page).getAttribute('data-from')),
		pixelSeconds: Number(await strip(page).getAttribute('data-pixel-seconds')),
	});
	await strip(page).focus();
	await page.keyboard.press('0');
	// Shown whole: the waveform's length, to the pixel columns the view is held to.
	await expect
		.poll(async () => {
			const { pixelSeconds } = await drawn();
			return Math.abs(pixelSeconds * box.width - LATE_SOUND.length) <= 2 * pixelSeconds;
		})
		.toBe(true);
	const xOf = async (t: number): Promise<number> => {
		const { from, pixelSeconds } = await drawn();
		return box.x + (t - from) / pixelSeconds;
	};

	// N steps to the first region, then to the next, at 4.6 s: the playhead goes there, past what the element states.
	const canvas = page.getByRole('application', { name: /^Labeling canvas:/ });
	await canvas.focus();
	await page.keyboard.press('n');
	await expect(page.getByTestId('temporal-status')).toContainText('· pause');
	await page.keyboard.press('n');
	await expect(page.getByTestId('temporal-status')).toContainText('· noise');
	await expect
		.poll(() => audio.evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeCloseTo(4.6, 3);
	const at = await audio.evaluate((el: HTMLMediaElement) => el.currentTime);

	// The first region's end, dragged from 2 s to the playhead, snaps to it and is saved there, in the item's samples.
	// The regions' lane lies under the ruler (18 px), the waveform (144), the speakers (16) and the parts (22).
	const lane = box.y + 18 + 144 + 16 + 22 + 12;
	const end = await xOf(2);
	await page.mouse.move(end - 2, lane);
	await page.mouse.down();
	await page.mouse.move(await xOf(at), lane, { steps: 8 });
	await page.mouse.up();
	const save = saved(page, 'c41f0e2a9b7d3e15/0/1');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		temporal: { id: string; time_start: number; time_end: number }[];
	};
	expect(body.temporal.map((t) => [t.id, t.time_start, t.time_end])).toEqual([
		['r1', 8000, Math.round(at * 8000)],
	]);
});

test('twenty thousand keyframes in view are drawn as how many there are along the lane, and as their own ticks once the view holds ten thousand or fewer', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// 85 minutes of film at 25 frames a second; 20 tracks of 1,000 keyframes each, one every 120 frames.
	await serveFilm(page, 85 * 60);
	const rows = Array.from({ length: 20 }, (_, track) =>
		Array.from({ length: 1000 }, (_, k) =>
			labelRow({
				id: `k${track}-${k}`,
				x: 4 + (track % 5) * 60,
				y: 4 + Math.floor(track / 5) * 40,
				width: 40,
				height: 30,
				time_start: k * 120 + track,
				time_end: k * 120 + track,
				label: 'cart',
				group: `trk-${track}`,
			}),
		),
	).flat();
	await serveLabels(page, rows, '1/25');
	await page.goto('/projects/films/tasks/films-t1?project=films');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const lane = strip(page).locator('[data-row="objects"]');
	await expect(lane).toHaveAttribute('data-markers', '20000');

	// The whole film shown: every keyframe in view, past the ten thousand a lane draws one by one.
	await strip(page).focus();
	await page.keyboard.press('0');
	await expect(lane).toHaveAttribute('data-dense', 'true');
	// The lane is drawn: coloured from its first keyframes to its last, where the film beyond them has none.
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	const top = await strip(page).evaluate((el) => {
		// The lane's name in the gutter stands 2 px under its lane's top.
		const name = [
			...(el.parentElement?.querySelectorAll('[data-testid="strip-gutter"] span') ?? []),
		].find((span) => span.textContent?.trim() === 'Keyframes');
		return (name?.getBoundingClientRect().top ?? 0) - 2;
	});
	const [from = 0, to = 0] = ((await strip(page).getAttribute('data-view')) ?? '')
		.split('-')
		.map(Number);
	const at = (seconds: number) =>
		pixelAt(page, box.x + ((seconds - from) / (to - from)) * box.width, top + 10);
	const spread = ([r, g, b]: [number, number, number]): number =>
		Math.max(r, g, b) - Math.min(r, g, b);
	// Keyframes run to frame 119,899 (79 min 56 s); the film's last minutes hold none.
	await expect.poll(async () => spread(await at(2400))).toBeGreaterThan(40);
	expect(spread(await at(5000))).toBeLessThan(20);

	// Zoomed in about the playhead until the view holds half of them or fewer, each keyframe is a tick again: the
	// twenty tracks' keyframes at frame 12,000 and the 19 after it (480 s) are drawn, their own colour on the lane.
	await page.keyboard.press('+');
	await page.keyboard.press('+');
	await expect(lane).toHaveAttribute('data-dense', 'false');
	const [zoomedFrom = 0, zoomedTo = 0] = ((await strip(page).getAttribute('data-view')) ?? '')
		.split('-')
		.map(Number);
	expect(zoomedFrom < 480 && 481 < zoomedTo).toBe(true);
	await expect
		.poll(async () =>
			spread(
				await pixelAt(
					page,
					box.x + ((480.4 - zoomedFrom) / (zoomedTo - zoomedFrom)) * box.width,
					top + 10,
				),
			),
		)
		.toBeGreaterThan(40);
});
