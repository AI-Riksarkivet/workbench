import type { Page, Request } from '@playwright/test';
import { drawnPixels } from './canvas-pixels';
import { ipc } from './mock-annotations';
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

	// The waveform lane is 144 px under an 18 px ruler, read once the view stands still on the item's own stretch.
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
		inserts: { shape_type: string; label: string; text: string; t_start: number; t_end: number }[];
	};
	expect(body.inserts.map((r) => [r.shape_type, r.label, r.text])).toEqual([
		['segment', 'question', 'Berätta om hamnen.'],
	]);
	const [region] = body.inserts;
	expect(region && region.t_end - region.t_start).toBeGreaterThan(0.3);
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
		inserts: { id: string; t_start: number; t_end: number }[];
	};
	const [made] = inserted.inserts;
	expect(made && Math.round((made.t_end - made.t_start) * 10) / 10).toBe(1);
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
		temporal: { id: string; t_start: number; t_end: number }[];
	};
	expect(moved.temporal.map((t) => Math.round((t.t_end - (made?.t_end ?? 0)) * 1000))).toEqual([
		10,
	]);
});

test('a video’s box becomes a track, listed once by its class and number with its own controls; keyframed, stepped and put outside from visible buttons; the clock reads to the frame; and the playhead outlives a reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const frame = page.getByTestId('video-frame');
	await expect(frame.getByTestId('pixi-canvas')).toHaveAttribute('data-renderer', 'webgpu');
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
		inserts: { shape_type: string; label: string; group: string; t_start: number }[];
	};
	expect(body.inserts.map((r) => [r.shape_type, r.label, Math.round(r.t_start * 10) / 10])).toEqual(
		[
			['bbox', 'cart', 0],
			['bbox', 'cart', 1],
			['bbox', 'cart', 1],
		],
	);
	expect(new Set(body.inserts.map((r) => r.group)).size).toBe(1);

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
			t_start: t,
			t_end: t,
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
			body: Buffer.from(ipc(rows, [])),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
	await page.goto('/projects/films/tasks/films-t1?project=films');
	const stage = page.getByTestId('video-frame').getByTestId('pixi-canvas');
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
