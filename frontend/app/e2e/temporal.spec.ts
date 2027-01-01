import { readFileSync } from 'node:fs';
import type { Locator, Page, Request, Route } from '@playwright/test';
import { drawnPixels, pixelAt, pixelsIn } from './canvas-pixels';
import { labelRow, serveLabels } from './labels';
import { scrollsWhileMoved } from './hand';
import type { Row } from './mock-projects';
import { canvasReading, rebuildsOf } from './readings';
import { LATE_SOUND, seededFilm, serveFilm, serveLateSound } from './recording';
import { bandOf, BANDS, type SpectrogramPlan } from '@workbench/timeline/spectrogram';
import { railState, slid } from './rail';
import { animationFrames, expect, test, person, signIn, watchCsp } from './session';

// The labeling canvas over a recording and a video: the demo's recording in tones (`tests/tones.py`) and its film, whose
// descriptor, parts, speakers, waveform and film the stand-in viewer answers as the real viewer recorded them
// (`seeded-answers.json`). One time strip carries the waveform, the speakers on one lane, the parts, the regions and, on a
// video, ONE objects lane (the selected track's keyframes, or every track's as ticks); the frame above it is the shared
// image stage, and the tracks are listed at the side, each with its own controls.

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

/** The stretch the strip draws, to the bit: its first and last moments and the seconds a pixel lasts. */
const stretch = (page: Page): Promise<{ from: number; to: number; pixelSeconds: number }> =>
	strip(page).evaluate((el: HTMLElement) => {
		const [from, pixelSeconds] = [Number(el.dataset['from']), Number(el.dataset['pixelSeconds'])];
		return { from, to: from + pixelSeconds * el.clientWidth, pixelSeconds };
	});

const saved = (page: Page, unit: string): Promise<Request> =>
	page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().includes(`/api/annotations/${unit}?`),
	);

test('a recording opens on its waveform, offers no tool of a picture, a dragged region takes a class from the keys and a transcription, and is saved and read back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const violations = await watchCsp(page);
	// A link from before names its project a second time.
	await page.goto('/projects/sounds/tasks/sounds-t1?project=sounds');
	await expect(page).toHaveURL(/\/tasks\/sounds-t1$/);
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(
		'Labeling Intervju om hamnen 1952, 0:02–0:04',
	);
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'parts')).toEqual({ spans: 3, markers: 0 });
	expect((await rowSummary(page, 'speakers')).spans).toBeGreaterThanOrEqual(2);

	// It has no picture to adjust or draw on, so neither the bar nor the palette offers to.
	const bar = page.getByTestId('annotator-toolbar');
	await expect(bar.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
	for (const name of ['Display', 'Convert to polygon', 'Select', 'Pan'])
		await expect(bar.getByRole('button', { name, exact: true })).toHaveCount(0);
	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	await expect(palette.getByRole('option', { name: /^Save/ })).toBeVisible();
	await expect(palette.getByRole('option', { name: /^Tool: / })).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);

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

	// Its layers are hidden and shown as a picture's are, off the strip and counted under it; they have a colour, and no
	// opacity, which would do nothing here.
	const layers = page.getByTestId('layer-panel');
	const spans = async () => (await rowSummary(page, 'regions:0')).spans;
	const letGo = () => page.getByRole('button', { name: 'Back to list' }).click();
	const hidden = page.getByTestId('regions-hidden');
	// The one worked on is drawn, whatever is hidden, until it is let go; and again once it is chosen in the list.
	await layers.getByRole('button', { name: 'Hide layer question' }).click();
	await expect(layers.getByRole('button', { name: 'Show layer question' })).toBeVisible();
	expect(await spans()).toBe(1);
	await letGo();
	await expect.poll(spans).toBe(0);
	await expect(hidden).toHaveText('1 hidden');
	const list = page.getByTestId('annotation-list');
	await list.getByRole('button', { name: /^question/ }).click();
	await expect.poll(spans).toBe(1);
	await expect(hidden).toHaveCount(0);
	await letGo();
	await expect.poll(spans).toBe(0);
	await layers.getByRole('button', { name: 'Show layer question' }).click();
	await expect(page.getByTestId('region-label')).toHaveText('question');
	await expect(hidden).toHaveCount(0);
	await layers.getByRole('button', { name: 'Colour of layer question' }).click();
	const picker = page.getByRole('dialog', { name: 'Colour of layer question' });
	await picker.getByRole('textbox', { name: 'Hex' }).fill('#008000');
	await expect(picker.getByRole('slider', { name: 'Opacity' })).toHaveCount(0);
	await page.keyboard.press('Escape');

	await page.reload();
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('region-label')).toHaveText('question');
	await expect(page.getByTestId('annotation-list').getByTitle('question').first()).toHaveCSS(
		'background-color',
		'rgb(0, 128, 0)',
	);
	expect(await violations()).toEqual([]);
});

test('a recording’s spectrogram is bright in each voice’s own band while it speaks, and dark there while the other does', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds/tasks/sounds-t1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-view', '1.50-4.50');
	// Read once every tile the view draws has arrived, and the strip laid out as it is then.
	await expect(strip(page)).toHaveAttribute('data-spectrogram', 'drawn');
	// The seeded recording (`scripts/seed_demo_corpus.py`): two-second turns, A, B, A, each a voice's harmonics over its
	// own fundamental, 196 Hz and 294 Hz, at 16 kHz, so its bands run from 0 to 8 kHz on the mel scale.
	const scale = { lowHz: 0, highHz: 8000, bands: BANDS } as SpectrogramPlan;
	const [a, b] = [bandOf(scale, 196), bandOf(scale, 294)];
	// The lane lies under the ruler (18 px) and the waveform (144), 96 px tall, a band a pixel, the lowest at its foot.
	const at = async (seconds: number, band: number): Promise<number> => {
		const box = await strip(page).boundingBox();
		if (!box) throw new Error('the time strip has no box');
		const pixel = await pixelAt(
			page,
			Math.round(box.x + ((seconds - 1.5) / 3) * box.width),
			box.y + 18 + 144 + 96 - band - 0.5,
		);
		return pixel.reduce((sum, c) => sum + c, 0);
	};
	// A's turn ends at 2 s and B's runs to 4 s: A's band at 1.75 s is far brighter than at 3 s (its cells, 208 and 93
	// of 255, measured on the seeded answer), and B's the other way.
	await expect.poll(async () => (await at(1.75, a)) - (await at(3, a))).toBeGreaterThan(80);
	expect((await at(3, b)) - (await at(1.75, b))).toBeGreaterThan(80);
	// And A speaks again from 4 s.
	expect((await at(4.25, a)) - (await at(3, a))).toBeGreaterThan(80);

	// Space on the lane's own button opens what it holds, and plays nothing.
	const menu = page.getByRole('button', { name: 'Spectrogram contrast and colours' });
	await menu.press('Space');
	await expect(menu).toHaveAttribute('aria-expanded', 'true');
	expect(await page.locator('audio').evaluate((el: HTMLMediaElement) => el.paused)).toBe(true);
});

test('M mutes a recording and lets it sound, as its sound button says; a region is marked from the keys the help lists for it, a start marked by mistake let go with Escape or by choosing a region, its end nudged 10 ms and the nudge undone with Ctrl+Z, and saved as its times; read and not worked on, the item lists the keys that go to a region and play it, and none that moves one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds/tasks/sounds-t1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const canvas = page.getByRole('application', { name: /^Labeling canvas:/ });
	await canvas.focus();
	const transport = page.getByTestId('media-transport');
	await page.keyboard.press('m');
	await expect(transport.getByRole('button', { name: 'Unmute' })).toHaveAttribute(
		'title',
		'Unmute (M)',
	);
	await page.keyboard.press('m');
	await expect(transport.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
	// Drawn down to nothing, the volume is whole again, as the button makes it.
	const volume = transport.getByRole('slider', { name: 'Volume' });
	await volume.focus();
	await page.keyboard.press('Home');
	await expect(transport.getByRole('button', { name: 'Unmute' })).toBeVisible();
	await page.keyboard.press('m');
	await expect(volume).toHaveAttribute('aria-valuetext', '100%');
	await page.keyboard.press('?');
	const keys = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	await expect(
		keys
			.getByRole('region', { name: 'The recording' })
			.getByRole('term')
			.filter({ hasText: 'Mute' })
			.locator('xpath=following-sibling::dd'),
	).toHaveText('M');
	await expect(keys.getByRole('region', { name: 'Tools' })).toHaveCount(0);
	await expect(keys.getByText(/at the playhead/)).toHaveCount(2);
	await page.keyboard.press('Escape');
	await expect(keys).toHaveCount(0);
	await canvas.focus();
	const status = page.getByTestId('temporal-status');
	await page.keyboard.press('[');
	await expect(status).toHaveText(
		/^\s*Region from 0:02\S*: press \] at its end, or Esc to let it go\.\s*$/,
	);
	await page.keyboard.press('Escape');
	await expect(status).toHaveText('Drag on the waveform to mark a region.');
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// Its end, nudged 10 ms later from the keys, then undone; then later again.
	await page.getByTestId('region-label').waitFor();
	await page.keyboard.press('Escape');
	await page.keyboard.press('[');
	await expect(status).toHaveText(/^\s*Region from /);
	await page.keyboard.press('n');
	await expect(status).toHaveText(/^\s*Region \S+ · answer\s*$/);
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

	await page.goto('/projects/sounds/tasks/sounds-t1?pass=browse');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await canvas.focus();
	await page.keyboard.press('?');
	const listed = keys.getByRole('region', { name: 'The recording' });
	await expect(listed).toContainText('Next region');
	await expect(listed).not.toContainText('Move the selected region');
});

test('a jump past the strip’s view while paused, by a key or the scrubber, moves the view to the playhead at the zoom it has, and one inside it moves nothing; opened again in the tab, the recording stands where it was left, its view on the playhead, and on its part, or at its start where it is no part, where it no longer reaches that far', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds?tab=items');
	const item = page.locator('a[href*="/tasks/sounds-t1"]').first();
	const canvas = page.getByTestId('temporal-canvas');
	const clock = page.getByTestId('clock');
	const scrubber = page.getByTestId('scrubber').getByRole('slider');
	await item.click();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	// The item is 2 s to 4 s of the recording's six: the playhead opens on its start, the view half a second wider each way.
	await expect(strip(page)).toHaveAttribute('data-view', '1.50-4.50');
	await expect(clock).toContainText('0:02');
	// The rail folds to icons beside an item, and the strip takes the width it leaves.
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await slid(page);
	await animationFrames(page, 2);
	const opened = await stretch(page);

	await canvas.focus();
	await page.keyboard.press('Shift+ArrowRight');
	await expect(clock).toContainText('0:03');
	expect(await stretch(page)).toEqual(opened);

	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect(clock).toContainText('0:05');
	const later = await stretch(page);
	expect(later.to).toBeGreaterThan(5);
	expect(later.pixelSeconds).toBe(opened.pixelSeconds);

	// The scrubber's arrows go five seconds back, before the view, and five on again, past it.
	await scrubber.press('ArrowLeft');
	await expect(clock).toContainText('0:00');
	expect((await stretch(page)).from).toBe(0);
	await scrubber.press('ArrowRight');
	await expect(clock).toContainText('0:05');
	expect((await stretch(page)).to).toBeGreaterThan(5);

	/** The item opened again: its view, once it stands on the part's three seconds. */
	const reopened = async (): Promise<{ from: number; to: number }> => {
		await page.goBack();
		await item.click();
		await expect(canvas).toHaveAttribute('data-ready', 'true');
		await expect
			.poll(async () => {
				const { from, to } = await stretch(page);
				return to - from;
			})
			.toBeCloseTo(3, 1);
		return stretch(page);
	};
	expect((await reopened()).to).toBeGreaterThan(5);
	await expect(clock).toContainText('0:05');

	// A visit left while the element is still on its way there, the bytes it waits for held back, keeps the place too.
	const bytes = seededFilm();
	const held: Route[] = [];
	await page.route('**/api/viewer/api/signed-media/*', async (route) => {
		if (route.request().headers()['range'] !== 'bytes=0-') return void held.push(route);
		await route.fulfill({
			status: 206,
			body: bytes.subarray(0, 32_768),
			contentType: 'video/webm',
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes 0-32767/${bytes.length}` },
		});
	});
	await page.goBack();
	await item.click();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	expect(await page.locator('audio').evaluate((el: HTMLMediaElement) => el.seeking)).toBe(true);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	for (const route of held) await route.abort().catch(() => undefined);
	expect((await reopened()).to).toBeGreaterThan(5);
	await expect(clock).toContainText('0:05');

	// Played and stopped from the bar, it opens again on the moment its sound stopped at.
	const sounded = (): Promise<number> =>
		page.locator('audio').evaluate((el: HTMLMediaElement) => el.currentTime);
	const play = page.getByRole('button', { name: 'Play', exact: true });
	await scrubber.press('ArrowLeft');
	await expect(clock).toContainText('0:00');
	await play.click();
	await expect.poll(sounded).toBeGreaterThan(0.2);
	await page.getByRole('button', { name: 'Pause', exact: true }).click();
	await expect(play).toBeVisible();
	const stopped = await sounded();
	await reopened();
	expect(await sounded()).toBeCloseTo(stopped, 4);

	// Kept from a longer recording, whose file a shorter one has replaced since, the place is none in this one.
	const keptPastTheEnd = () =>
		page.evaluate(() => {
			for (const key of Object.keys(sessionStorage))
				if (key.startsWith('workbench.playhead:')) sessionStorage.setItem(key, '60');
		});
	await keptPastTheEnd();
	expect((await reopened()).from).toBeCloseTo(1.5, 1);
	await expect(clock).toContainText('0:02');
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.declared.time = null;
		await route.fulfill({ response: answer, json: body });
	});
	await keptPastTheEnd();
	await page.reload();
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect(clock).toContainText('0:00');
});

test('Space or an arrow pressed before a recording has been read goes on from its part, or from the place it was left at', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds?tab=items');
	const item = page.locator('a[href*="/tasks/sounds-t1"]').first();
	const canvas = page.getByTestId('temporal-canvas');
	const clock = page.getByTestId('clock');
	const sounded = (): Promise<number> =>
		page.locator('audio').evaluate((el: HTMLMediaElement) => el.currentTime);
	let holding = false;
	const held: Route[] = [];
	await page.route('**/api/viewer/api/signed-media/*', (route) => {
		if (!holding) return route.continue();
		held.push(route);
	});
	/** The item opened, and `key` pressed on it while its sound's bytes are held back, which puts the clock at `time`. */
	const openPressing = async (key: string, time: string): Promise<void> => {
		holding = true;
		await item.click();
		await expect(strip(page)).toHaveAttribute('data-ready', 'true');
		await canvas.focus();
		await page.keyboard.press(key);
		await expect(clock).toContainText(time);
		await expect(canvas).toHaveAttribute('data-ready', 'false');
		holding = false;
		for (const route of held.splice(0)) await route.continue();
		await expect(canvas).toHaveAttribute('data-ready', 'true');
	};
	// The item is 2 s to 4 s of the recording's six.
	await openPressing('Shift+ArrowRight', '0:03');
	await expect(clock).toContainText('0:03');
	await page.keyboard.press('Shift+ArrowRight');
	await expect(clock).toContainText('0:04');
	await page.goBack();
	await openPressing(' ', '0:04');
	expect(await sounded()).toBeGreaterThanOrEqual(4);
	await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});

test('a time strip scrolled while its recording plays stays where it was scrolled to, through a stop as well, until the playhead is put somewhere again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sounds/tasks/sounds-t1');
	const canvas = page.getByTestId('temporal-canvas');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-view', '1.50-4.50');
	const sounded = (): Promise<number> =>
		page.locator('audio').evaluate((el: HTMLMediaElement) => el.currentTime);
	const { pixelSeconds } = await stretch(page);
	const pointer = await onStrip(page, 0.5, 40);
	await page.mouse.move(pointer.x, pointer.y);
	// Slowly, so the playhead is still well before the end when the strip has been read there.
	await page.locator('audio').evaluate((el: HTMLMediaElement) => {
		el.playbackRate = 0.25;
	});
	await canvas.focus();
	await page.keyboard.press(' ');
	await expect.poll(sounded).toBeGreaterThan(2);
	// To the recording's end, ahead of the playhead.
	await page.mouse.wheel(0, 1.6 / pixelSeconds);
	await expect(strip(page)).toHaveAttribute('data-view', '3.00-6.00');
	const scrolled = await sounded();
	expect(scrolled).toBeLessThan(3);
	await expect.poll(sounded).toBeGreaterThan(scrolled + 0.1);
	await expect(strip(page)).toHaveAttribute('data-view', '3.00-6.00');
	await page.keyboard.press(' ');
	await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await expect(strip(page)).toHaveAttribute('data-view', '3.00-6.00');

	await page.keyboard.press('Shift+ArrowLeft');
	const at = await sounded();
	await expect.poll(async () => (await stretch(page)).from).toBeLessThanOrEqual(at);
	expect((await stretch(page)).to).toBeGreaterThan(at);
});

test('over the time strip a plain wheel scrolls in time, as with Shift, and with Ctrl it zooms about the pointer, nothing around the strip scrolling; over lanes that do not all fit it scrolls them', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// So low a window leaves the lanes less than their height: the box they are in could scroll.
	await page.setViewportSize({ width: 1280, height: 560 });
	await page.goto('/projects/films/tasks/films-t1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-view', '0.00-3.75');
	const { pixelSeconds } = await stretch(page);
	/** Each box a wheel could scroll, from the strip out to the page: how far it is scrolled, and how far it could be. */
	const around = (): Promise<{ at: number; room: number }[]> =>
		strip(page).evaluate((el) => {
			const boxes: { at: number; room: number }[] = [];
			for (let box = el.parentElement; box; box = box.parentElement)
				if (box === document.documentElement || getComputedStyle(box).overflowY === 'auto')
					boxes.push({ at: box.scrollTop, room: box.scrollHeight - box.clientHeight });
			return boxes;
		});
	const still = await around();
	expect(still.some(({ room }) => room > 0)).toBe(true);

	const pointer = await onStrip(page, 0.25, 40);
	await page.mouse.move(pointer.x, pointer.y);
	const from = async (): Promise<number> => (await stretch(page)).from;
	await page.mouse.wheel(0, 120);
	await expect.poll(from).toBeCloseTo(120 * pixelSeconds, 6);
	await page.keyboard.down('Shift');
	await page.mouse.wheel(0, 80);
	await page.keyboard.up('Shift');
	await expect.poll(from).toBeCloseTo(200 * pixelSeconds, 6);
	const later = await stretch(page);
	expect(later.pixelSeconds).toBe(pixelSeconds);

	await page.keyboard.down('Control');
	await page.mouse.wheel(0, -60);
	await page.keyboard.up('Control');
	await expect.poll(async () => (await stretch(page)).pixelSeconds).toBeLessThan(pixelSeconds);
	// A quarter of the way across, where the pointer is, the same moment as before, to the pixel.
	const closer = await stretch(page);
	const under = (view: { from: number; to: number }): number =>
		view.from + (view.to - view.from) / 4;
	expect(Math.abs(under(closer) - under(later))).toBeLessThan(pixelSeconds);
	expect(await around()).toEqual(still);

	// The lanes lie under the ruler (18 px) and the waveform (40).
	const lanes = await onStrip(page, 0.25, 18 + 40 + 11);
	await page.mouse.move(lanes.x, lanes.y);
	await page.mouse.wheel(0, 120);
	await expect.poll(async () => (await around()).some(({ at }) => at > 0)).toBe(true);
	expect(await stretch(page)).toEqual(closer);
	await page.keyboard.down('Shift');
	await page.mouse.wheel(0, 80);
	await page.keyboard.up('Shift');
	await expect.poll(from).toBeCloseTo(closer.from + 80 * closer.pixelSeconds, 6);
});

test('a video’s box becomes a track, listed once by its class and number with its own controls; keyframed, stepped and put outside from visible buttons, the strip’s view going where the playhead goes; the clock reads to the frame; the keys that mark a region of time, which its project’s classes do not, are neither listed nor answered; and read and not worked on, it lists none that edits a track', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	const itsKeys = help.getByRole('region', { name: 'The video' });
	await page.goto('/projects/films/tasks/films-t1?pass=browse');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await page.keyboard.press('?');
	await expect(itsKeys).toContainText('Step a frame back or on');
	await expect(itsKeys).not.toContainText(/track/i);

	await page.goto('/projects/films/tasks/films-t1');
	const frame = page.getByTestId('video-frame');
	await expect(frame.getByTestId('image-stage')).toHaveAttribute('data-fitted', /^[\d.]+x[\d.]+$/);
	await expect(page.getByTestId('annotate-count')).toBeHidden();
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'parts')).toEqual({ spans: 2, markers: 0 });
	await expect(page.getByTestId('clock-frame')).toHaveText(/^frame \d+$/);

	// On a video the keys help states the rule and lists each key once, with its meaning there.
	await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
	await expect(itsKeys).toContainText('move in time');
	await expect(itsKeys).toContainText('Copy the selected track’s box to the next frame');
	// Ten milliseconds are less than a frame.
	await expect(itsKeys).not.toContainText('Move the playhead 10 ms');
	await expect(help).toContainText('the wheel scrolls in time');
	await expect(help).toContainText('Step a frame back or on');
	await expect(help).not.toContainText('Move the cursor, or with Pan the view');
	// This project's classes mark no region of time and the item holds none: nothing that is about one is offered, and [
	// asks for no ].
	await expect(itsKeys).not.toContainText(/region/i);
	await page.keyboard.press('Escape');
	await expect(help).toBeHidden();
	await expect(page.getByRole('button', { name: /^(Snap|Loop)$/ })).toHaveCount(0);
	await page.keyboard.press('[');
	await expect(page.getByTestId('temporal-status')).toHaveText(/^Draw a box on the frame/);
	// A recording's step of 10 ms is none on a video, but the browser's own Alt+← is still kept from leaving the page.
	const leaves = await page.getByTestId('temporal-canvas').evaluate((el) =>
		el.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'ArrowLeft',
				altKey: true,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
	expect(leaves).toBe(false);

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
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 26');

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
	const layers = page.getByTestId('layer-panel');
	await expect(layers.getByText('1', { exact: true })).toBeVisible();
	// The picture says how many of its objects it leaves out.
	const hidden = page.getByTestId('hidden-count');
	await expect(hidden).toHaveCount(0);
	await layers.getByRole('button', { name: 'Hide layer cart' }).click();
	await expect(hidden).toHaveText('1 hidden');
	await layers.getByRole('button', { name: 'Show layer cart' }).click();
	await expect(hidden).toHaveCount(0);

	// Its boxes are drawn over the picture, so their parts are the reader's to fade, and no name is over them. An arrow on
	// a slider is the slider's: the film steps by the one pressed after it alone.
	const frameNow = async () =>
		Number((await page.getByTestId('clock-frame').textContent())?.replace(/\D/g, ''));
	const before = await frameNow();
	await page.getByRole('button', { name: 'Display', exact: true }).click();
	const display = page.getByRole('dialog', { name: 'Display', exact: true });
	await expect(display.getByRole('button', { name: 'Hide rectangles' })).toBeVisible();
	await expect(display.getByRole('button', { name: 'Hide names' })).toHaveCount(0);
	await display.getByRole('slider', { name: 'Outline opacity' }).focus();
	await page.keyboard.press('ArrowLeft');
	await expect(display.getByText('79%', { exact: true })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(display).toHaveCount(0);
	const volume = page.getByRole('slider', { name: 'Volume' });
	await volume.focus();
	await page.keyboard.press('ArrowLeft');
	await expect(volume).not.toHaveAttribute('aria-valuenow', '100');
	await volume.blur();
	await page.keyboard.press('ArrowLeft');
	await expect.poll(frameNow).toBe(before - 1);
	await page.keyboard.press('ArrowRight');
	await expect.poll(frameNow).toBe(before);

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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// The inspector names the track as the list does and lists its keyframes; a press goes to one, and the transport's
	// keyframe buttons step between them.
	await list.getByRole('button', { name: /^cart #1 .*keyframes/ }).click();
	await expect(page.getByTestId('detail-name')).toHaveText(/^cart #1 · track · 3 keyframes$/);
	await expect(page.getByTestId('detail-track')).toHaveText('cart #1');
	const keyframes = page.getByTestId('detail-keyframes').getByRole('button');
	await expect(keyframes).toHaveCount(3);
	// A track is a box at every keyframe, so none is made a polygon, and the button says so.
	await page.getByRole('button', { name: 'Convert to polygon' }).hover();
	// Found by its words: another button's tooltip may still be closing beside it.
	await expect(
		page.locator('[data-slot="tooltip-content"]').filter({ hasText: 'a track is made of boxes' }),
	).toBeVisible();
	const clock = page.getByTestId('clock');
	const next = page.getByRole('button', { name: 'Next frame', exact: true });
	// The strip zoomed in on the last, as close as it shows the film (some 1.2 s), leaves the first before its view.
	await keyframes.last().click();
	await expect(clock).toContainText('0:01.04');
	for (let i = 0; i < 4; i += 1) await page.keyboard.press('+');
	const close = await stretch(page);
	expect(close.from).toBeGreaterThan(0.5);
	await keyframes.first().click();
	await expect(clock).toContainText('0:00.00');
	expect(await stretch(page)).toMatchObject({ from: 0, pixelSeconds: close.pixelSeconds });
	await page.getByRole('button', { name: 'Next keyframe', exact: true }).click();
	await expect(clock).toContainText('0:01.00');
	// Six frames on, stepped one by one, is past the view's end.
	expect((await stretch(page)).to).toBeLessThan(1.24);
	for (let i = 0; i < 6; i += 1) await next.click();
	await expect(clock).toContainText('0:01.24');
	expect((await stretch(page)).to).toBeGreaterThan(1.24);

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
});

/** A track's keyframe on the film, as the annotator answers it: a `cart` box on frame `frame`, in the film's time base. */
const keyframeRow = (id: string, group: string, x: number, frame = 0): Row =>
	labelRow({
		id,
		group,
		x,
		y: 20,
		width: 40,
		height: 30,
		time_start: frame,
		time_end: frame,
		label: 'cart',
	});

/** The film's task opened holding `rows`. */
async function openFilmHolding(page: Page, rows: Row[]): Promise<void> {
	await serveLabels(page, rows, '1/25');
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
}

test('a locked track takes no verdict and its region no retime from the keys, each refusal said, and a relabel of a selection holding the track labels the others and says it was locked, not that all were labeled', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await openFilmHolding(page, [
		keyframeRow('k1', 'trk-1', 10),
		keyframeRow('k2', 'trk-2', 80),
		keyframeRow('k3', 'trk-3', 150),
		// A stretch of time the second track's object is in, a region of its own: one of that track's rows.
		{
			...keyframeRow('s2', 'trk-2', 0, 25),
			shape_type: 'segment',
			time_end: 50,
			width: 0,
			height: 0,
		},
	]);
	const list = page.getByTestId('annotation-list');
	const entry = (name: string) => list.getByRole('button', { name: new RegExp(`^${name} track`) });
	await expect(entry('cart #3')).toBeVisible();
	await list.getByRole('button', { name: 'Lock cart #2', exact: true }).click();

	// Its keyframe turned down from the keys: refused, and the refusal is what is said, not that it was rejected.
	await entry('cart #2').click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('r');
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'cart #2 is locked: unlock it to change it.',
	);
	await page.getByRole('button', { name: 'Back to list', exact: true }).click();

	// The region's end nudged a frame later from the keys: refused, said, and nothing to save.
	await list.getByRole('button', { name: /^cart 0:01/ }).click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('>');
	await expect(page.getByText('cart #2 is locked: unlock it to change it.')).toBeVisible();

	// All three chosen and labeled boat: the two unlocked are, and the notice says so, naming the locked one.
	await page.getByRole('button', { name: 'Back to list', exact: true }).click();
	await entry('cart #1').click({ modifiers: ['ControlOrMeta'] });
	await entry('cart #2').click({ modifiers: ['ControlOrMeta'] });
	await entry('cart #3').click({ modifiers: ['ControlOrMeta'] });
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('1');
	await expect(page.getByText('Labeled 2 of 3 “boat”: cart #2 is locked')).toBeVisible();

	// What is saved is the two relabels, and no retime.
	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		edits: { id: string; label?: string }[];
		temporal?: unknown[];
	};
	expect(body.edits.map((e) => [e.id, e.label]).sort()).toEqual([
		['k1', 'boat'],
		['k3', 'boat'],
	]);
	expect(body.temporal ?? []).toEqual([]);
});

test('a text span of a locked track keeps its edges when they are moved from the keys, and goes with the words it marked when its line is corrected', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// The film's task, with a class that marks text, so its lines are shown under the picture.
	await page.route('**/api/annotator/tasks/films-t1', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const answer = await route.fetch();
		const task = (await answer.json()) as { ontology: { classes: Record<string, unknown>[] } };
		task.ontology.classes.push({
			name: 'vehicle',
			tools: ['text'],
			required: false,
			transcribe: false,
			attributes: [],
		});
		await route.fulfill({ response: answer, json: task });
	});
	const line = 'The cart rolls past the gate.';
	await openFilmHolding(page, [
		keyframeRow('k1', 'trk-1', 10),
		keyframeRow('k2', 'trk-2', 80),
		{ ...keyframeRow('l1', '', 0, 0), shape_type: 'segment', time_end: 25, label: '', text: line },
		{
			...keyframeRow('l2', '', 0, 25),
			shape_type: 'segment',
			time_end: 50,
			label: '',
			text: 'Rain.',
		},
		// "cart" in the line, a span of the second track's object.
		{
			...keyframeRow('s2', 'trk-2', 0, 0),
			shape_type: 'text',
			width: 0,
			height: 0,
			label: 'vehicle',
			text: 'cart',
			parent_id: 'l1',
			char_start: 4,
			char_end: 8,
		},
	]);
	const lane = page.getByTestId('text-lane');
	await expect(lane.getByTestId('span-stretch')).toHaveText(['cart']);
	const list = page.getByTestId('annotation-list');
	await list.getByRole('button', { name: 'Lock cart #2', exact: true }).click();

	// The span chosen and its start moved a character from the keys: refused, said, and the span is where it was.
	await list.getByRole('button', { name: /^vehicle/ }).click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('Alt+Shift+ArrowRight');
	await expect(page.getByText('cart #2 is locked: unlock it to change it.')).toBeVisible();
	await expect(lane.getByTestId('span-stretch')).toHaveText(['cart']);

	// The line corrected so its word is gone: the span goes with it, as part of the correction. What is typed for another
	// line meanwhile stays in that line's editor.
	await page.getByRole('button', { name: 'Correct the text of line 2' }).click();
	const other = page.getByRole('textbox', { name: 'Correct line 2' });
	await other.fill('Rain, and wind.');
	await page.getByRole('button', { name: 'Correct the text of line 1' }).click();
	const editor = page.getByRole('textbox', { name: 'Correct line 1' });
	await editor.fill('It rolls past the gate.');
	await editor.press('Enter');
	await expect(lane).toContainText('It rolls past the gate.');
	await expect(lane.getByTestId('span-tag')).toHaveCount(0);
	await expect(other).toHaveValue('Rain, and wind.');
	await other.press('Escape');
	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		edits: { id: string; text?: string }[];
		deletes: string[];
		spans?: unknown[];
	};
	expect(body.edits).toEqual([{ id: 'l1', text: 'It rolls past the gate.' }]);
	expect(body.deletes).toEqual(['s2']);
	expect(body.spans ?? []).toEqual([]);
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
		.map(({ track, t }, i) =>
			labelRow({
				id: `b${i}`,
				x: 4 + (track % 5) * 60 + t * 4,
				y: 4 + Math.floor(track / 5) * 40,
				width: 40,
				height: 30,
				time_start: t * 25,
				time_end: t * 25,
				label: 'cart',
				group: `trk-${track}`,
			}),
		);
	expect(rows).toHaveLength(50);
	await serveLabels(page, rows, '1/25');
	await page.goto('/projects/films/tasks/films-t1');
	const stage = page.getByTestId('video-frame').getByTestId('image-stage');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	// The list holds the 20 tracks, one entry each: it draws those in its view, and each says how many there are.
	const tracks = page.getByTestId('annotation-list').getByRole('listitem');
	await expect(tracks.first()).toHaveAttribute('aria-setsize', '20');
	await expect(tracks.first().getByTestId('track-number')).toBeVisible();

	// The picture is drawn with its boxes: the stage's coloured pixels, read off a screenshot.
	await expect
		.poll(() => drawnPixels(page, stage, { whole: true }), {
			message: "coloured pixels over the whole video's image stage, with 20 tracks and 50 boxes",
		})
		.toBeGreaterThan(2000);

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
	expect(
		await drawnPixels(page, stage, { whole: true }),
		"coloured pixels over the whole video's image stage, after a box was drawn",
	).toBeGreaterThan(2000);
});

/** The element that is a video's sound and clock: the hidden `<audio>` beside the app's own decoder (path A′). */
const film = (page: Page) => page.getByTestId('film-clock');

/** The `<video>` element of a video the app's decoder does not draw (`frames-approximate`). */
const elementFilm = (page: Page) => page.getByTestId('video-frame').locator('video');

/** The demo’s film made to keep the element’s path: the browser said to have no decoder for it (`packages/timeline/src/film/film.ts`). */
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
	await page.goto('/projects/films/tasks/films-t1');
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
	await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, (route) =>
		signingFails && route.request().method() === 'POST'
			? route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } })
			: route.fallback(),
	);
	await page.goto('/projects/films/tasks/films-t1');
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
	await page.goto('/projects/films/tasks/films-t1?perf=1');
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

/** A film's box row: a track's keyframe on frame `frame` of the film's 25 a second where it names a `group`, else a box
 *  pinned to that frame. */
const filmBox = (
	id: string,
	frame: number,
	box: { x: number; y: number; width: number; height: number },
	group: string,
): Row => labelRow({ id, ...box, time_start: frame, time_end: frame, label: 'cart', group });

/** Every write the page makes into a GPU buffer, from before the app starts: the bytes written into storage buffers
 *  (records and style tables) and into uniforms, and those into the tracks' stretches alone. */
interface Writes {
	storage: number;
	storageCalls: number;
	uniformCalls: number;
	stretches: number;
}

async function watchWrites(page: Page): Promise<() => Promise<Writes>> {
	await page.addInitScript(() => {
		const seen = { storage: 0, storageCalls: 0, uniformCalls: 0, stretches: 0 };
		Object.assign(window, { __writes: seen });
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (
			this: GPUQueue,
			buffer: GPUBuffer,
			offset: number,
			data: BufferSource,
			dataOffset?: number,
			size?: number,
		) {
			const bytes = size ?? data.byteLength - (dataOffset ?? 0);
			if (buffer.label === 'track stretches') seen.stretches += bytes;
			if (buffer.usage & GPUBufferUsage.STORAGE) {
				seen.storage += bytes;
				seen.storageCalls += 1;
			} else if (buffer.usage & GPUBufferUsage.UNIFORM) seen.uniformCalls += 1;
			return write.call(this, buffer, offset, data as never, dataOffset, size);
		} as typeof write;
	});
	return () =>
		page.evaluate(() => ({
			...(window as unknown as { __writes: Writes }).__writes,
		}));
}

test('a track’s box is drawn by the GPU where the track’s rules put it, within a pixel, on six frames: before its first keyframe, on one, between two, held toward an outside one, absent after it, and held after its last', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const keys = [
		filmBox('k3', 3, { x: 20, y: 30, width: 40, height: 30 }, 'trk-a'),
		filmBox('k7', 7, { x: 60, y: 50, width: 80, height: 40 }, 'trk-a'),
		filmBox('k9', 9, { x: 60, y: 50, width: 80, height: 40 }, 'trk-a'),
		filmBox('k11', 11, { x: 0, y: 0, width: 0, height: 0 }, 'trk-a'),
		filmBox('k12', 12, { x: 30, y: 20, width: 50, height: 60 }, 'trk-a'),
	];
	await serveLabels(page, keys, '1/25');
	// Where the track's rules (`#lib/labels/tracks.ts`) put its box on each frame read: none before its first
	// keyframe; on one; half way between two; held still toward an outside keyframe; none after it; held after its last.
	const expected: [number, { x: number; y: number; width: number; height: number } | null][] = [
		[1, null],
		[3, { x: 20, y: 30, width: 40, height: 30 }],
		[5, { x: 40, y: 40, width: 60, height: 35 }],
		[10, { x: 60, y: 50, width: 80, height: 40 }],
		[11, null],
		[14, { x: 30, y: 20, width: 50, height: 60 }],
	];
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 0');
	const picture = page.getByTestId('video-frame').getByTestId('image-stage-picture');
	// One image pixel a CSS pixel, the picture's origin at the canvas's top left, the pointer off the canvas.
	await page.mouse.move(0, 0);
	expect(
		await page.evaluate(() =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView({ zoom: 1, panX: 0, panY: 0 }),
		),
	).toBe(1);
	const next = page.getByRole('button', { name: 'Next frame', exact: true });
	const hide = page.getByRole('button', { name: 'Hide layer cart' });
	const show = page.getByRole('button', { name: 'Show layer cart' });
	/** The picture without the words over it that say how much it leaves out. */
	const pictured = () =>
		picture.screenshot({ style: '[data-testid="hidden-count"] { visibility: hidden }' });

	let frame = 0;
	for (const [at, want] of expected) {
		while (frame < at) {
			await next.click();
			frame += 1;
			await expect(page.getByTestId('clock-frame')).toHaveText(`frame ${frame}`);
		}
		await page.mouse.move(0, 0);
		const withBox = await pictured();
		await hide.click();
		await page.mouse.move(0, 0);
		await expect(show).toBeVisible();
		const without = await pictured();
		await show.click();
		// The middle of each edge of the outline: on the row and the column through the box's middle, the centres of the
		// first and the last run of pixels the layer changed.
		const drawn = await page.evaluate(
			async ([a, b, mid]) => {
				const read = async (bytes: readonly number[]) => {
					const bitmap = await createImageBitmap(
						new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
					);
					const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
					ctx.drawImage(bitmap, 0, 0);
					return {
						data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data,
						width: bitmap.width,
						height: bitmap.height,
					};
				};
				const [x, y] = [await read(a), await read(b)];
				const changed = (px: number, py: number) => {
					const i = (py * x.width + px) * 4;
					return (
						Math.max(
							...[0, 1, 2].map((c) => Math.abs((x.data[i + c] ?? 0) - (y.data[i + c] ?? 0))),
						) > 48
					);
				};
				let any = false;
				for (let py = 0; py < x.height && !any; py += 1)
					for (let px = 0; px < x.width && !any; px += 1) any = changed(px, py);
				if (!any || mid === null) return any ? 'drawn' : null;
				const edges = (n: number, at: (k: number) => boolean): [number, number] => {
					const on = Array.from({ length: n }, (_, k) => at(k));
					const first = on.indexOf(true);
					let firstEnd = first;
					while (on[firstEnd + 1]) firstEnd += 1;
					const last = on.lastIndexOf(true);
					let lastStart = last;
					while (on[lastStart - 1]) lastStart -= 1;
					return [(first + firstEnd + 1) / 2, (lastStart + last + 1) / 2];
				};
				const [left, right] = edges(x.width, (px) => changed(px, Math.floor(mid.y)));
				const [top, bottom] = edges(x.height, (py) => changed(Math.floor(mid.x), py));
				return { left, right, top, bottom };
			},
			[
				[...withBox],
				[...without],
				want && { x: want.x + want.width / 2, y: want.y + want.height / 2 },
			] as const,
		);
		if (want === null) {
			expect(drawn, `frame ${at}`).toBeNull();
			continue;
		}
		if (drawn === null || drawn === 'drawn') throw new Error(`frame ${at}: no outline read`);
		expect(Math.abs(drawn.left - want.x), `frame ${at} left`).toBeLessThanOrEqual(1);
		expect(Math.abs(drawn.right - (want.x + want.width)), `frame ${at} right`).toBeLessThanOrEqual(
			1,
		);
		expect(Math.abs(drawn.top - want.y), `frame ${at} top`).toBeLessThanOrEqual(1);
		expect(
			Math.abs(drawn.bottom - (want.y + want.height)),
			`frame ${at} bottom`,
		).toBeLessThanOrEqual(1);
	}
});

test('a link from a track’s keyframe is drawn while its track is in the picture, and not once the track has gone out', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// Track A from frame 3 until it goes out at frame 11; track B the whole film. The link runs from A's first keyframe
	// to B's, along image row 45.
	await serveLabels(
		page,
		[
			filmBox('a3', 3, { x: 20, y: 30, width: 40, height: 30 }, 'trk-a'),
			filmBox('a11', 11, { x: 0, y: 0, width: 0, height: 0 }, 'trk-a'),
			filmBox('b0', 0, { x: 120, y: 30, width: 40, height: 30 }, 'trk-b'),
			filmBox('b20', 20, { x: 120, y: 30, width: 40, height: 30 }, 'trk-b'),
		],
		'1/25',
		[{ name: 'follows', from_shape: 'a3', to_shape: 'b0' }],
	);
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 0');
	expect(
		await page.evaluate(() =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView({ zoom: 1, panX: 0, panY: 0 }),
		),
	).toBe(1);
	const picture = page.getByTestId('video-frame').getByTestId('image-stage-picture');
	const at = (await picture.boundingBox())!;
	/** A link's amber pixels in the column through image x 90, halfway between the tracks' boxes. */
	const amber = async () => {
		const column = await pixelsIn(page, {
			x: Math.round(at.x) + 90,
			y: Math.round(at.y) + 38,
			width: 1,
			height: 14,
		});
		return column.filter(([r, g, b]) => r > 200 && g > 120 && g < 200 && b < 90).length;
	};
	const next = page.getByRole('button', { name: 'Next frame', exact: true });
	const step = async (to: number) => {
		for (;;) {
			const now = Number((await page.getByTestId('clock-frame').textContent())!.split(' ')[1]);
			if (now === to) return;
			await next.click();
			await expect(page.getByTestId('clock-frame')).toHaveText(`frame ${now + 1}`);
		}
	};
	await page.mouse.move(0, 0);
	await step(5);
	await expect.poll(amber).toBeGreaterThanOrEqual(2);
	await step(12);
	await page.mouse.move(0, 0);
	await expect.poll(amber).toBe(0);
});

test('a time region chosen on a video draws no editor and no highlight on the picture, where it has no shape', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveLabels(
		page,
		[labelRow({ id: 'seg', shape_type: 'segment', time_end: 20, label: 'cart' })],
		'1/25',
	);
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 0');
	const box = (await page
		.getByTestId('video-frame')
		.getByTestId('image-stage-picture')
		.boundingBox())!;
	// The picture inside the stage's own edge, which a focus ring may outline.
	const clip = { x: box.x + 4, y: box.y + 4, width: box.width - 8, height: box.height - 8 };
	await page.mouse.move(0, 0);
	const before = await page.screenshot({ clip });
	await page.getByTestId('annotation-list').getByRole('button', { name: /cart/ }).first().click();
	await expect(page.getByTestId('annotation-detail')).toBeVisible();
	await page.mouse.move(0, 0);
	// Two frames on, whatever a selection draws on the stage is drawn.
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	expect(Buffer.compare(await page.screenshot({ clip }), before)).toBe(0);
});

test('an outline drawn on one frame of a video is on that frame alone, and there again when the reader comes back to it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const points = [20, 20, 120, 20, 120, 90];
	const box = { x: 20, y: 20, width: 100, height: 70 };
	await serveLabels(
		page,
		[{ ...filmBox('flag', 0, box, ''), shape_type: 'polygon', polygon: points }],
		'1/25',
	);
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const frame = page.getByTestId('clock-frame');
	await expect(frame).toHaveText('frame 0');
	const picture = page.getByTestId('video-frame').getByTestId('image-stage-picture');
	const hide = page.getByRole('button', { name: 'Hide layer cart' });
	const show = page.getByRole('button', { name: 'Show layer cart' });
	const pictured = async (): Promise<Buffer> => {
		await page.mouse.move(0, 0);
		await animationFrames(page, 2);
		return picture.screenshot({
			style: '[data-testid="hidden-count"] { visibility: hidden }',
		});
	};
	/** Whether the outline is in the frame: whether the picture is another with its layer hidden. */
	const outlined = async (): Promise<boolean> => {
		const drawn = await pictured();
		await hide.click();
		await expect(show).toBeVisible();
		const without = await pictured();
		await show.click();
		await expect(hide).toBeVisible();
		return Buffer.compare(drawn, without) !== 0;
	};
	expect(await outlined()).toBe(true);
	await page.getByRole('button', { name: 'Next frame', exact: true }).click();
	await expect(frame).toHaveText('frame 1');
	expect(await outlined()).toBe(false);
	await page.getByRole('button', { name: 'Previous frame', exact: true }).click();
	await expect(frame).toHaveText('frame 0');
	expect(await outlined()).toBe(true);
});

test('a video with 20 tracks of 30 keyframes plays with no buffer written but the playhead’s uniforms and one render a frame; a keyframe moved rewrites its two stretches, 128 bytes; and a save that touched no track names none of its rows', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const rows = Array.from({ length: 20 }, (_, track) =>
		Array.from({ length: 30 }, (_, k) =>
			filmBox(
				`t${track}k${k}`,
				k * 4,
				{
					x: 4 + (track % 5) * 60 + (k % 2) * 6,
					y: 4 + Math.floor(track / 5) * 40,
					width: 40,
					height: 30,
				},
				`trk-${track}`,
			),
		),
	).flat();
	// One box pinned to the first frame, in no track: the save below deletes it.
	rows.push(filmBox('pinned', 0, { x: 250, y: 160, width: 30, height: 20 }, ''));
	await serveLabels(page, rows, '1/25');
	const writes = await watchWrites(page);
	await page.goto('/projects/films/tasks/films-t1?perf=1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const readout = page.locator(
		'[data-testid="perf-readout"][data-canvas="labeling canvas (video)"]',
	);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('0');
	// The canvas is ready, and draws its picture, before the driver has compiled the shapes' pipelines off the frame
	// (`shape-layer.ts`, `pipelinesCompiled`): on a loaded machine seconds later, when the first frame that has them
	// uploads the tracks and the rows. The count begins after that upload, so what it counts is the playing alone.
	await expect.poll(async () => (await writes()).stretches).toBeGreaterThan(0);
	const presented = await watchDrawn(page);
	const before = {
		renders: await settledCount(readout, 'data-frames'),
		rebuilds: await settledCount(readout, 'data-rebuilds'),
		frames: (await presented()).frames,
		writes: await writes(),
	};
	await page.keyboard.press(' ');
	await expect.poll(async () => (await presented()).frames - before.frames).toBeGreaterThan(20);
	await page.keyboard.press(' ');
	await expect.poll(() => film(page).evaluate((el: HTMLMediaElement) => el.paused)).toBe(true);
	const renders = (await settledCount(readout, 'data-frames')) - before.renders;
	const frames = (await presented()).frames - before.frames;
	const after = await writes();
	// Each frame drawn is one render of the stage, the boxes moved by the playhead's uniform alone: no record and no
	// row of style written, the shapes built again for none of them. The pinned box leaves the picture after the first
	// frame, its 8 bytes of style written once: the one rebuild.
	expect(renders).toBeGreaterThan(20);
	expect(renders).toBeLessThanOrEqual(frames + 2);
	expect(after.storage - before.writes.storage).toBeLessThanOrEqual(8);
	expect(after.uniformCalls - before.writes.uniformCalls).toBeGreaterThanOrEqual(frames);
	expect((await settledCount(readout, 'data-rebuilds')) - before.rebuilds).toBeLessThanOrEqual(1);

	// One image pixel a CSS pixel, the picture's origin at the canvas's top left: a box is where its row says.
	await page.mouse.move(0, 0);
	await page.evaluate(() =>
		(
			globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
		).__workbenchStageView({ zoom: 1, panX: 0, panY: 0 }),
	);
	const stage = await page
		.getByTestId('video-frame')
		.getByTestId('image-stage-picture')
		.boundingBox();
	if (!stage) throw new Error('the stage has no box');
	const list = page.getByTestId('annotation-list');
	const keyframes = page.getByTestId('detail-keyframes').getByRole('button');

	// Back on the first frame, the pinned box deleted and saved: the save names that row alone, none of a track's.
	await list.getByRole('button', { name: /^cart #1 .*keyframes/ }).click();
	await keyframes.first().click();
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 0');
	await page.mouse.click(stage.x + 265, stage.y + 170);
	await expect(page.getByTestId('detail-name')).not.toContainText('track');
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('Delete');
	// The rows are this test's own, so the save is answered here: taken, as the annotator takes it.
	await page.route('**/api/annotations/f1a07c3e9d2b4e68/0/0?*', (route) =>
		route.request().method() === 'POST'
			? route.fulfill({ json: { saved: 1, version: 1 } })
			: route.fallback(),
	);
	const save = saved(page, 'f1a07c3e9d2b4e68/0/0');
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as Record<string, unknown[]>;
	expect(body.deletes).toEqual(['pinned']);
	for (const key of ['edits', 'inserts', 'geometry', 'spans', 'temporal'])
		expect(body[key], key).toEqual([]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// On a keyframe's own frame (track 1's sixth, frame 20, its box at 10, 4), the box dragged: the two stretches it
	// ends and starts are written again, and nothing else of the tracks.
	await list.getByRole('button', { name: /^cart #1 .*keyframes/ }).click();
	await keyframes.nth(5).click();
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 20');
	const moving = await writes();
	await page.mouse.move(stage.x + 30, stage.y + 20);
	await page.mouse.down();
	await page.mouse.move(stage.x + 42, stage.y + 26, { steps: 4 });
	await page.mouse.up();
	await expect.poll(async () => (await writes()).stretches - moving.stretches).toBeGreaterThan(0);
	// Every frame the drag set off drawn: the canvas's frame count has stopped moving.
	await settledCount(readout, 'data-frames');
	expect((await writes()).stretches - moving.stretches).toBeLessThanOrEqual(128);
});

test('the picture’s performance panel opens beside its chip inside the picture, leaving the time strip’s chip in view and pressable, and the strip’s inside the page’s content, zoomed or not', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1?perf=1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const chipOf = (canvas: string) =>
		page.locator(`[data-testid="perf-readout"][data-canvas="${canvas}"]`);
	const pictureChip = chipOf('labeling canvas (video)');
	const stripChip = chipOf('time strip');
	/** Whether the strip's chip is what a press at its middle reaches. */
	const reachable = () =>
		stripChip.evaluate((el) => {
			const box = el.getBoundingClientRect();
			const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
			return top !== null && el.contains(top);
		});
	for (const zoomed of [false, true]) {
		if (zoomed)
			await page.getByRole('button', { name: 'Zoom in on the time line', exact: true }).click();
		await pictureChip.click();
		const panel = page.getByTestId('perf-panel');
		await expect(panel).toBeVisible();
		const within = (await page.getByTestId('video-frame').boundingBox())!;
		const box = (await panel.boundingBox())!;
		expect(box.y + box.height).toBeLessThanOrEqual(within.y + within.height + 1);
		expect(await reachable()).toBe(true);
		await page.keyboard.press('Escape');
		await expect(panel).toHaveCount(0);
		// The strip's own panel stays inside the page's content, never past it nor under the sidebar.
		await stripChip.click();
		await expect(panel).toBeVisible();
		const content = (await page.locator('#main-content').boundingBox())!;
		const stripBox = (await panel.boundingBox())!;
		expect(stripBox.x).toBeGreaterThanOrEqual(content.x - 1);
		expect(stripBox.x + stripBox.width).toBeLessThanOrEqual(content.x + content.width + 1);
		expect(stripBox.y).toBeGreaterThanOrEqual(content.y - 1);
		await page.keyboard.press('Escape');
		await expect(panel).toHaveCount(0);
	}
});

test('pressing the performance chip of the image canvas, or of a recording’s time strip, opens its panel and leaves the page where it was, with no more of it to scroll', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const scrolled = (): Promise<{ at: number; room: number }> =>
		page.evaluate(() => {
			const { scrollTop, scrollHeight, clientHeight } = document.documentElement;
			return { at: scrollTop, room: scrollHeight - clientHeight };
		});
	for (const [address, canvas] of [
		['/projects/pages/tasks/pages-t1?perf=1', 'labeling canvas'],
		['/projects/sounds/tasks/sounds-t1?perf=1', 'time strip'],
	] as const) {
		await page.goto(address);
		const chip = page.locator(`[data-testid="perf-readout"][data-canvas="${canvas}"]`);
		await expect(chip).not.toHaveAttribute('data-frames', '0');
		const before = await scrolled();
		await chip.click();
		// The focus moves to the panel's first control, at its foot, which a browser scrolls into view.
		const copy = page.getByTestId('perf-panel').getByRole('button', { name: 'Copy readings' });
		await expect(copy).toBeFocused();
		expect(await scrolled()).toEqual(before);
	}
});

test('the readout counts a strip’s layout and a pan’s mask pass inside a frame’s prepare, the stage’s pass apart from its uploads and from the wait for the GPU, and a slow frame as a stall with the scripts behind it', async ({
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
	await page.goto('/projects/films/tasks/films-t1?perf=1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	const PICTURE = 'labeling canvas (video)';

	// The strip's rows were packed before its first frame's callback: that work is in the frame's prepare.
	await expect
		.poll(async () => (await canvasReading(page, 'time strip')).phases?.done.ms?.count ?? 0)
		.toBeGreaterThan(0);
	const line = await canvasReading(page, 'time strip');
	expect(rebuildsOf(line)).toBeGreaterThan(0);
	expect(line.phases.prepare.carriedMs?.count).toBeGreaterThanOrEqual(rebuildsOf(line));

	// A zoom of the picture, step by step: each step's mask pass runs after the render the step made, and is counted
	// in the prepare of the next.
	const frame = await page.getByTestId('video-frame').boundingBox();
	if (!frame) throw new Error('the frame has no box');
	await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
	for (let step = 0; step < 4; step += 1) {
		const drawn = (await canvasReading(page, PICTURE)).frames;
		await page.mouse.wheel(0, -120);
		// The step's own render, before the next step.
		await expect
			.poll(async () => (await canvasReading(page, PICTURE)).frames)
			.toBeGreaterThan(drawn);
	}
	await expect
		.poll(async () => (await canvasReading(page, PICTURE)).phases?.prepare.carriedMs?.count ?? 0)
		.toBeGreaterThan(0);
	const picture = await canvasReading(page, PICTURE);
	// The stage's pass is its own phase beside the uploads, each of which is counted with its bytes; the wait for the
	// GPU is `done`, and no figure is named "render".
	expect(picture.phases.upload.totalCalls).toBeGreaterThan(0);
	expect(picture.phases.upload.totalBytes).toBeGreaterThan(0);
	expect(picture.phases.upload.calls?.max).toBeGreaterThan(0);
	expect(picture.phases.upload.bytes?.max).toBeGreaterThan(0);
	expect(picture.phases.done.ms?.count).toBeGreaterThan(0);
	expect(Object.keys(picture).filter((key) => /^(render(?!er$)|frameMs)/.test(key))).toEqual([]);

	// One upload made to take 80 ms inside a frame (a zoom step moves the stage, whose frame writes its view's uniform):
	// the frame is a stall whose time is its upload's, not its encoding's or its prepare's, with what the browser says
	// ran in it.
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

test('a playing video’s frame is drawn by the image stage’s own renderer, and the shapes drawn after it show above it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// One box over the film's middle, on its first frame.
	await serveLabels(
		page,
		[filmBox('b0', 0, { x: 40, y: 30, width: 120, height: 80 }, 'trk-0')],
		'1/25',
	);
	await page.goto('/projects/films/tasks/films-t1');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const stage = page.getByTestId('video-frame').getByTestId('image-stage');
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.mouse.move(0, 0);

	// On the box's frame: the stage draws the box over the picture, and with its layer hidden, leaves the frame as it
	// was.
	await expect
		.poll(() => drawnPixels(page, stage, { whole: true }), {
			message: "coloured pixels over the whole video's image stage, on the box's frame",
		})
		.toBeGreaterThan(2000);
	const withBox = await stage.screenshot();
	await page.getByRole('button', { name: 'Hide layer cart' }).click();
	await expect(page.getByRole('button', { name: 'Show layer cart' })).toBeVisible();
	await page.mouse.move(0, 0);
	await expect.poll(async () => Buffer.compare(await stage.screenshot(), withBox) !== 0).toBe(true);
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
	await page.getByRole('button', { name: 'Show layer cart' }).click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

	// Playing: every frame is the stage's picture, drawn and changing.
	const presented = await watchDrawn(page);
	await page.keyboard.press(' ');
	await expect.poll(async () => (await presented()).frames).toBeGreaterThan(5);
	const first = await stage.screenshot();
	await expect
		.poll(() => drawnPixels(page, stage, { whole: true }), {
			message: "coloured pixels over the whole video's image stage, while the video plays",
		})
		.toBeGreaterThan(2000);
	await expect.poll(async () => Buffer.compare(await stage.screenshot(), first) !== 0).toBe(true);
	await page.keyboard.press(' ');
});

test('a press that starts a box while a video plays pauses it on the frame shown, and the box is saved on that frame', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1');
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
	// oxlint-disable-next-line no-restricted-properties -- the drag's length is what is proved: the film does not play on under it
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
				if (!race.slow) {
					time?.set?.call(this, value);
					return;
				}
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
	await page.goto('/projects/films/tasks/films-t1');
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
	const rows = [0, 1].map((t) => keyframeRow(`k${t}`, 'trk-0', 20 + t * 10, t * 25));
	await serveLabels(page, rows, '1/25');
	await page.goto('/projects/films?tab=items');
	const item = page.locator('a[href*="/tasks/films-t1"]').first();
	const frame = page.getByTestId('video-frame');
	// Each stage of the opening the canvas can be left at: the page shown, the frame's stage made, and the track drawn
	// at the playhead. The suite fails the test on any error the page throws while it puts the canvas away.
	const stages: (() => Promise<void>)[] = [
		() => expect(frame).toBeVisible(),
		() =>
			expect(frame.getByTestId('image-stage')).toHaveAttribute('data-fitted', /^[\d.]+x[\d.]+$/),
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

test('a region chosen in the list is drawn selected on the strip from one write of the axis, no row uploaded again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// One region of the 8 kHz recording, from 2 s, where the playhead opens, to 3.5 s.
	await serveLabels(
		page,
		[
			labelRow({
				id: 'r1',
				shape_type: 'segment',
				label: 'question',
				time_start: 16_000,
				time_end: 28_000,
				time_base_den: 8000,
			}),
		],
		'1/8000',
	);
	await page.goto('/projects/sounds/tasks/sounds-t1?perf=1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	expect(await rowSummary(page, 'regions:0')).toEqual({ spans: 1, markers: 0 });
	const [from = 0, to = 0] = ((await strip(page).getAttribute('data-view')) ?? '')
		.split('-')
		.map(Number);
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	// The region's upper side, at its middle: the regions' lane lies under the ruler (18 px), the waveform (144), the spectrogram (96), the
	// speakers (16) and the parts (22), and a region is drawn from 2 px under its lane's top.
	const side = {
		x: box.x + ((3 - from) / (to - from)) * box.width,
		y: box.y + 18 + 144 + 96 + 16 + 22 + 2,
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
		rebuilds: rebuildsOf(after) - rebuildsOf(before),
	}).toEqual({ calls: 1, rebuilds: 0 });
});

test('the toolbar zooms in to where a sample is 24 pixels wide and then says it is the closest zoom; there two regions of two samples each stand apart, N, or a press in the list, brings a region into view at that zoom, and an edge dragged by one sample’s width is saved one sample on', async ({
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
	await page.goto('/projects/sounds/tasks/sounds-t1');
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
	// The regions' lane lies under the ruler (18 px), the waveform (144), the spectrogram (96), the speakers (16) and the parts (22).
	const lane = box.y + 18 + 144 + 96 + 16 + 22 + 12;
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
	// Chosen in the list it is gone to as well.
	await page.getByRole('button', { name: 'Back to list', exact: true }).click();
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^pause/ })
		.click();
	await expect(selected).toContainText('· pause');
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
});

/** The 8 kHz recording open on one region from 2.5 to 3.5 s, the view closed in on 3 s, where its edges are in it. */
async function openOnRegion(page: Page) {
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
	// The suite's annotator holds no such row: a save is answered here, and what the canvas sent is what is read.
	const saves: { id: string; time_start: number; time_end: number }[] = [];
	/** A save sent is answered once this is over. */
	const answer = { after: Promise.resolve() };
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'POST') return route.fallback();
		saves.push(...(route.request().postDataJSON().temporal ?? []));
		await answer.after;
		await route.fulfill({ json: { saved: 1, version: 1 } });
	});
	await page.goto('/projects/sounds/tasks/sounds-t1');
	await expect(strip(page)).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	const box = await strip(page).boundingBox();
	if (!box) throw new Error('the time strip has no box');
	await strip(page).focus();
	const closeIn = async (): Promise<void> => {
		await page.locator('audio').evaluate((el: HTMLMediaElement) => (el.currentTime = 3));
		// The strip's keys zoom about the playhead it has been told of.
		await expect(page.getByTestId('clock')).toHaveText(/^\s*0:03/);
		await page.keyboard.press('0');
		await expect.poll(async () => (await stretch(page)).from).toBe(0);
		for (let i = 0; i < 3; i += 1) await page.keyboard.press('+');
		await expect.poll(async () => (await stretch(page)).from).toBeGreaterThan(1.5);
	};
	await closeIn();
	/** Where `seconds` is in the regions' lane: under the ruler (18 px), the waveform (144), the spectrogram (96), the
	 *  speakers (16) and the parts (22). */
	const at = async (seconds: number) => {
		const { from, pixelSeconds } = await stretch(page);
		return { x: box.x + (seconds - from) / pixelSeconds, y: box.y + 18 + 144 + 96 + 16 + 22 + 12 };
	};
	const hold = async (from: number, to: number): Promise<void> => {
		const [taken, held] = [await at(from), await at(to)];
		await page.mouse.move(taken.x, taken.y);
		await page.mouse.down();
		await page.mouse.move(held.x, held.y, { steps: 4 });
	};
	return { box, saves, answer, at, hold, closeIn, said: page.getByTestId('temporal-status') };
}

test('a region’s edge is taken past the time strip’s own edge and past its other edge, each saved as it was let go and undone at once; [ and ] where they would leave it no length change nothing and say why, a save that lands meanwhile or not, until an edit is made', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const { box, saves, answer, at, hold, closeIn, said } = await openOnRegion(page);
	for (const [seconds, cursor] of [
		[3, 'grab'],
		[3.5, 'ew-resize'],
		[2.5, 'ew-resize'],
	] as const) {
		const { x, y } = await at(seconds);
		await page.mouse.move(x, y);
		await expect(strip(page)).toHaveCSS('cursor', cursor);
	}
	const save = async () => {
		const before = saves.length;
		await page.keyboard.press('Control+s');
		await expect.poll(() => saves.length).toBe(before + 1);
		return saves.at(-1);
	};

	// Held past the right by a hand that is never still, the view goes along and the edge with it.
	await hold(3.5, 3.6);
	const { to } = await stretch(page);
	const outside = { x: box.x + box.width + 60, y: (await at(3)).y };
	await scrollsWhileMoved(page, outside, async () =>
		expect((await stretch(page)).to).toBeGreaterThan(to + 0.5),
	);
	await page.mouse.up();
	const end = (await stretch(page)).to * 8000;
	const far = await save();
	expect(far).toMatchObject({ id: 'r1', time_start: 20_000 });
	expect(Math.abs((far?.time_end ?? 0) - end)).toBeLessThan(80);
	await page.keyboard.press('Control+z');
	await expect(said).toContainText('0:02.5–0:03.5');

	// Its end past its start: as short as can still be taken, 4 pixels.
	await closeIn();
	await hold(3.5, 2.2);
	await page.mouse.up();
	const least = 4 * (await stretch(page)).pixelSeconds * 8000;
	// Its answer is held back: the save lands once the refusals below are said.
	const landed = Promise.withResolvers<void>();
	answer.after = landed.promise;
	const short = await save();
	expect(short).toMatchObject({ id: 'r1', time_start: 20_000 });
	expect(Math.abs((short?.time_end ?? 0) - 20_000 - least)).toBeLessThan(2);
	await page.keyboard.press('Control+z');
	await expect(said).toContainText('0:02.5–0:03.5');

	for (const [seconds, key, why] of [
		[4, '[', 'The region cannot start here: it ends before the playhead.'],
		[1, ']', 'The region cannot end here: it starts after the playhead.'],
	] as const) {
		await page
			.locator('audio')
			.evaluate((el: HTMLMediaElement, to) => (el.currentTime = to), seconds);
		await page.keyboard.press(key);
		await expect(page.getByText(why)).toBeVisible();
		await expect(said).toContainText('0:02.5–0:03.5');
	}
	const state = page.getByTestId('canvas-save');
	await expect(state).toContainText('Saving');
	landed.resolve();
	await expect(state).not.toContainText('Saving');
	const refused = page.getByTestId('canvas-notice').filter({ hasText: 'cannot end here' });
	await expect(refused).toHaveCount(1);
	await page.keyboard.press('.');
	await expect(refused).toHaveCount(0);
});

test('a region held on the time strip is given up with Escape, which leaves it selected, and when the browser takes the pointer away: it stays as it was, with nothing to save', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const { hold, said } = await openOnRegion(page);
	const taken = {
		escape: () => page.keyboard.press('Escape'),
		cancelled: () =>
			strip(page).evaluate((el) =>
				el.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })),
			),
		'capture lost': () => strip(page).evaluate((el) => el.releasePointerCapture(1)),
	};
	for (const [how, take] of Object.entries(taken)) {
		await hold(3.5, 3.7);
		await expect(said, how).toContainText('· question');
		await take();
		const { x, y } = (await strip(page).boundingBox()) ?? { x: 0, y: 0 };
		await page.mouse.move(x + 300, y + 308);
		await page.mouse.up();
		await expect(said, how).toContainText('0:02.5–0:03.5');
		await expect(page.getByRole('button', { name: /^Undo/ }), how).toBeDisabled();
	}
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
	await page.goto('/projects/sounds/tasks/sounds-t1');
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

	// Zoomed in eight steps about the playhead, on the item's own start at 2 s: a quarter of a second around it.
	await strip(page).focus();
	for (let i = 0; i < 8; i += 1) await page.keyboard.press('+');
	const close = await drawn();
	expect([close.from < 2, close.from + close.across > 2, close.across < 0.3]).toEqual([
		true,
		true,
		true,
	]);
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

test('a recording that states less than it plays opens on its part’s whole stretch though its waveform comes after the element’s metadata and its own row after all the page’s other reads, is spanned whole on the waveform’s length, steps with N to a region past what its element states, and a region’s end dragged there is saved there', async ({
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
	// The item's own row, which says which part of the recording it is, takes a second.
	await page.route('**/api/viewer/api/atlas/chunks/by-key*', async (route) => {
		await new Promise((done) => setTimeout(done, 1000));
		await route.fallback();
	});
	// The waveform is answered once the element has read its metadata, stating its 3.03 s.
	let answer = (): void => {};
	await serveLateSound(page, new Promise<void>((done) => (answer = done)));
	await page.goto('/projects/sounds/tasks/sounds-t1');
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
	// The regions' lane lies under the ruler (18 px), the waveform (144), the spectrogram (96), the speakers (16) and the parts (22).
	const lane = box.y + 18 + 144 + 96 + 16 + 22 + 12;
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
	await page.goto('/projects/films/tasks/films-t1');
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
