import type { Page } from '@playwright/test';
import { pixelAt } from './canvas-pixels';
import {
	AT,
	drawnNumber,
	drawnOffTheClock,
	FILM_TASK,
	filmFrame as frame,
	filmState,
	frameDrawn,
	FRAME_BYTES,
	leaveFilm as leave,
	numberAt,
	openFilm as open,
	serveTestFilm,
	setSpeed,
	settled,
	steady,
	step,
	toldOtherThanSaid,
	truthOf,
	watchPlaying,
	type Seen,
} from './films';
import { labelRow } from './labels';
import { EDGE } from './ports';
import { expect, test, person, signIn, watchCsp } from './session';

// A video on path A′ (ADR 0045, `@workbench/timeline/film`): its frames read from the file by mediabunny, decoded by WebCodecs
// and drawn by the image stage from a ring of textures; a hidden `<audio>` is its sound and clock. Each test film
// carries its frame number in its pixels (`scripts/test_films.py`), so what is drawn is read off the stage and held
// to what FFmpeg presents of the file (`<film>.json`). What a film costs (how near the clock the picture is, a step's
// time, the long and the large films, a refill) is read by `perf/films.ts`, never gated on.

type Rgb = [number, number, number];

/** The sound's loudest frequency, the element's time and the audio context's own clock, as the page reads them. */
type Pitch = { hz: number; at: number; heard: number };

/** Where frame 900's keyframe begins in `jump.mp4`: its first byte, 4.6 MiB in (read with PyAV). */
const KEYFRAME_900 = 4_825_771;

/** The ring's byte budget, set before the app starts, to `frames` frames of a 320 × 180 test film. */
async function ringOf(page: Page, frames: number): Promise<void> {
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
	}, frames * FRAME_BYTES);
}

/** The numbers of the frames drawn from the `from`th on, by their times (the test films are 30 fps). */
async function drawnSince(page: Page, from: number): Promise<number[]> {
	const state = await filmState(page);
	return state.drawn.slice(from).map((pts) => Math.round((pts / state.resolution) * 30));
}

/** The frame drawn's number, through `drawnNumber`, once it stops changing. */
async function landed(page: Page): Promise<number | null> {
	await settled(page);
	return drawnNumber(page);
}

test('a film is drawn and stepped before its clock element has read its media, and stays on the frame stepped to once it has', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const served = await serveTestFilm(page, 'bframes.mp4', '1/30', { holdClock: true });
	await page.goto(FILM_TASK);
	await frameDrawn(page);
	expect(await drawnNumber(page)).toBe(0);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await step(page, 5);
	expect(await drawnNumber(page)).toBe(5);
	served.releaseClock();
	await expect
		.poll(() => page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.readyState))
		.toBeGreaterThanOrEqual(2);
	await settled(page);
	expect(await drawnNumber(page)).toBe(5);
	// The element's clock was put inside the frame stepped to, so playing starts on it.
	const { shown } = await filmState(page);
	const clock = await page
		.getByTestId('film-clock')
		.evaluate((el: HTMLMediaElement) => el.currentTime);
	expect(clock - (shown?.seconds ?? Number.NaN)).toBeGreaterThanOrEqual(0);
	expect(clock - (shown?.seconds ?? Number.NaN)).toBeLessThan(1 / 30);
	await step(page, 1);
	expect(await drawnNumber(page)).toBe(6);
	await leave(page);
});

test('a video is decoded and drawn by the app under its content security policy, with a clean console, and plays, also after seeking again and again where it already is @journey-play', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const violations = await watchCsp(page);
	await open(page, 'bframes.mp4', '1/30');
	expect(await drawnNumber(page)).toBe(0);
	const state = await filmState(page);
	expect({
		width: state.width,
		height: state.height,
		sound: state.sound,
		notes: state.notes,
	}).toEqual({
		width: 320,
		height: 180,
		sound: true,
		notes: [],
	});
	await page.keyboard.press(' ');
	await expect.poll(() => drawnNumber(page), { timeout: 10_000 }).toBeGreaterThan(15);
	await page.keyboard.press(' ');
	for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
	await page.keyboard.press(' ');
	await expect
		.poll(() => page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeGreaterThan(1);
	await page.keyboard.press(' ');
	expect(await violations()).toEqual([]);
});

test('what the demuxer makes of each film’s edit list: the frames it presents are FFmpeg’s, a trimmed start left out and a delayed one kept', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	for (const [name, base] of [
		['bframes.mp4', '1/30'],
		['trimmed.mp4', '1/30'],
		['delayed.mp4', '1/30'],
		['uneven.webm', '1/1000'],
	] as const) {
		await open(page, name, base);
		const truth = truthOf(name).frames;
		const first = truth[0];
		if (!first) throw new Error(`${name} presents no frame`);
		// The first frame drawn is FFmpeg's first presented frame, at its time.
		await expect.poll(() => drawnNumber(page)).toBe(first.number);
		const state = await filmState(page);
		expect(state.notes, name).toEqual([]);
		expect(state.shown?.seconds, name).toBeCloseTo(first.time, 3);
		await leave(page);
	}
});

for (const [name, said, title] of [
	[
		'two-edits.mp4',
		'its timeline has more than one edit, which the frame reader does not follow.',
		// The library's own words are the note's tooltip, not its text.
		/multiple edits are not currently supported/,
	],
	[
		'rotated.mp4',
		'its picture is turned 90° by its file, which the frame reader does not turn.',
		null,
	],
	// Refused before a frame is decoded.
	['wide.mp4', /its frames are 8448 × 64, larger than this GPU’s \d+ a side\./, null],
] as const) {
	test(`${name}: a file the frame reader cannot follow keeps the element’s path, its frames said to be approximate, and why`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Annotator'));
		await serveTestFilm(page, name, '1/30');
		await page.goto(FILM_TASK);
		await expect(frame(page)).toHaveAttribute('data-path', 'element');
		const note = frame(page).getByTestId('frames-approximate');
		const prefix = 'Frames are approximate for this video: ';
		await expect(note).toHaveText(
			typeof said === 'string' ? prefix + said : new RegExp(`^${prefix}${said.source}$`),
		);
		if (!title) return;
		await expect(note).toHaveAttribute('title', title);
		// Its clock inside the last frame, where a step puts it, Play starts over.
		const video = frame(page).locator('video');
		const clock = () => video.evaluate((el: HTMLVideoElement) => el.currentTime);
		const length = () => video.evaluate((el: HTMLVideoElement) => el.duration);
		await expect.poll(length).toBeGreaterThan(0);
		const last = (await length()) - 0.6 / 30;
		await video.evaluate((el: HTMLVideoElement, at) => (el.currentTime = at), last);
		await expect.poll(clock).toBeCloseTo(last, 3);
		await page.getByRole('button', { name: 'Play', exact: true }).click();
		await expect.poll(clock).toBeLessThan(last / 2);
		await expect.poll(clock).toBeGreaterThan(0.1);
	});
}

test('two frames at one time step in presentation order, each drawn as itself', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// Frames 44 and 45 share one time: each is a frame of its own, stepped onto in turn and back.
	await open(page, 'same-time.mp4', '1/30');
	await step(page, 43);
	const seen: (number | null)[] = [await drawnNumber(page)];
	for (let i = 0; i < 4; i += 1) {
		await step(page, 1);
		seen.push(await drawnNumber(page));
	}
	for (let i = 0; i < 4; i += 1) {
		await step(page, -1);
		seen.push(await drawnNumber(page));
	}
	expect(seen).toEqual([43, 44, 45, 46, 47, 46, 45, 44, 43]);
});

test('a decoder closed from outside is made again, and the next step draws the right frame', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 5);
	expect(
		await page.evaluate(() =>
			(
				globalThis as unknown as { __workbenchFilmCloseDecoder: () => number }
			).__workbenchFilmCloseDecoder(),
		),
	).toBe(1);
	// Far enough on that the frame is not in the ring: the closed decoder must decode it.
	await step(page, 70);
	expect(await drawnNumber(page)).toBe(75);
});

test('stepping on through 330 frames across six keyframe groups draws each frame in turn, decodes none twice and restarts and flushes nothing, its queue at most 4; the ring stays within its byte budget, and the third of it behind the playhead is stepped back through with nothing decoded', async ({
	page,
	context,
}) => {
	test.setTimeout(150_000);
	await signIn(context, person('Annotator'));
	// 300 slots, of which the ring keeps at least a third, 100, behind the playhead once it is full: what it holds beyond
	// that is room the frames ahead have not taken, which a promise cannot count on.
	await ringOf(page, 300);
	await open(page, 'jump.mp4', '1/30');
	const truth = truthOf('jump.mp4').frames;
	const start = await filmState(page);
	const from = start.drawn.length;
	await step(page, 330);
	const there = await settled(page);
	expect(await drawnSince(page, from)).toEqual(truth.slice(1, 331).map((f) => f.number));
	expect(there.decodedAgain).toBe(0);
	// Decoded on across the groups: no restart from a keyframe, and no flush short of the file's end (its 1200th frame);
	// never more than 4 chunks queued in the decoder.
	expect({
		restarts: there.stats.restarts - start.stats.restarts,
		flushes: there.stats.flushes - start.stats.flushes,
	}).toEqual({ restarts: 0, flushes: 0 });
	expect(there.stats.maxQueue).toBeLessThanOrEqual(4);
	// Full: more frames were decoded than it holds, so it has let go of some, and never held more than its budget.
	expect(there.ring.slots).toBe(300);
	expect(there.ring.held).toBe(300);
	expect(there.ring.bytes).toBeLessThanOrEqual(there.ring.budget);
	await step(page, -100);
	expect(await drawnNumber(page)).toBe(230);
	const back = await filmState(page);
	expect(back.steps.slice(-100).every((s) => s.inRing)).toBe(true);
	expect(back.decodedAgain).toBe(0);
	expect(back.ring.bytes).toBeLessThanOrEqual(back.ring.budget);
});

test('paused, the frames after the one shown are decoded while the person looks at it: a step taken once the decoder has settled is drawn from the ring, step after step', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	// More steps than the frames kept ready after one frame (8): each step's frame must set the decoder going on again.
	for (let i = 0; i < 12; i += 1) {
		await settled(page);
		await step(page, 1);
	}
	expect(await drawnNumber(page)).toBe(12);
	expect((await filmState(page)).steps.slice(-12).map((s) => s.inRing)).toEqual(
		Array.from({ length: 12 }, () => true),
	);
});

test('through a ring of 8 frames (as at 4K), stepping on to the last frame draws each frame in turn and decodes none twice, and a step back decoded again from its keyframe shows its own frame and no frame before it', async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await signIn(context, person('Annotator'));
	// 5 frames kept ahead: the step after them is decoded by going on, into the next group at each boundary; and 2 behind,
	// so stepping back soon leaves it, and each frame is decoded again from its group's keyframe, whose earlier frames
	// come out first.
	await ringOf(page, 8);
	await open(page, 'bframes.mp4', '1/30');
	const truth = truthOf('bframes.mp4').frames;
	let from = (await filmState(page)).drawn.length;
	await step(page, 359);
	expect(await drawnSince(page, from)).toEqual(truth.slice(1, 360).map((f) => f.number));
	const on = await settled(page);
	expect(on.ring.slots).toBe(8);
	expect(on.decodedAgain).toBe(0);
	from = on.drawn.length;
	await step(page, -20);
	expect(await drawnNumber(page)).toBe(339);
	// Some steps back leave the ring and are decoded again; each such decode keeps the third of the ring behind its frame
	// (2 of 8), so most of the steps after it are answered from the ring.
	const cold = (await filmState(page)).steps.slice(-20).filter((s) => !s.inRing).length;
	expect(cold).toBeGreaterThan(2);
	expect(cold).toBeLessThanOrEqual(10);
	// Every frame drawn on the way is the frame a step was to, in order: 358 down to 339.
	expect(await drawnSince(page, from)).toEqual(
		Array.from({ length: 20 }, (_, i) => truth[358 - i]?.number),
	);
});

test('a file whose picture neither the app’s decoder nor the element can decode says its picture cannot be shown, and why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveTestFilm(page, 'hevc.mp4', '1/30');
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('no-picture')).toHaveText(
		/^This video’s picture cannot be shown in this browser: this browser cannot decode hvc1\.[\w.]+\. Its sound plays\.$/,
	);
	await expect(frame(page).getByTestId('frames-approximate')).toHaveCount(0);
});

test('a file the browser says it has no decoder for keeps the element’s path, which shows its frames, said to be approximate', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.addInitScript(() => {
		VideoDecoder.isConfigSupported = async (config) => ({ supported: false, config });
	});
	await serveTestFilm(page, 'bframes.mp4', '1/30');
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		/^Frames are approximate for this video: this browser cannot decode avc1\.[\w.]+\.$/,
	);
	await expect(frame(page).getByTestId('no-picture')).toHaveCount(0);
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
});

test('a lost GPU device draws the frame shown again on a new one, with no reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.addInitScript(() => {
		const devices: GPUDevice[] = [];
		(window as unknown as { __lose: () => void }).__lose = () => devices.at(-1)?.destroy();
		(window as unknown as { __devices: () => number }).__devices = () => devices.length;
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor) {
			const device = await requestDevice.call(this, descriptor);
			devices.push(device);
			return device;
		};
	});
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 12);
	expect(await drawnNumber(page)).toBe(12);
	// A mark on this document: a reload would make a new one without it.
	await page.evaluate(() => ((window as unknown as { __page: string }).__page = 'first'));
	await page.evaluate(() => (window as unknown as { __lose: () => void }).__lose());
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { __devices: () => number }).__devices()))
		.toBe(2);
	await expect.poll(() => drawnNumber(page)).toBe(12);
	await step(page, 1);
	expect(await drawnNumber(page)).toBe(13);
	expect(await page.evaluate(() => (window as unknown as { __page?: string }).__page)).toBe(
		'first',
	);
});

for (const [name, base] of [
	['bframes.mp4', '1/30'],
	['trimmed.mp4', '1/30'],
	['delayed.mp4', '1/30'],
	['uneven.webm', '1/1000'],
] as const) {
	test(`${name}: at 20 places, played at 0.5, 1 and 2×, the frame drawn is the one the clock names, stays on pause, steps to its neighbours, and plays on from itself`, async ({
		page,
		context,
	}) => {
		test.setTimeout(240_000);
		await signIn(context, person('Annotator'));
		await open(page, name, base);
		const truth = truthOf(name).frames;
		const order = truth.map((f) => f.number);
		const rates = [0.5, 1, 2] as const;
		for (let place = 0; place < 20; place += 1) {
			const rate = rates[place % 3] ?? 1;
			await setSpeed(page, rate);
			await page.keyboard.press(' ');
			// The first play at each speed runs on past the sound's start (half a second), the rest are each a start alone.
			const seen = await watchPlaying(page, place < 3 ? 1000 : 150 + ((place * 37) % 200));
			await page.keyboard.press(' ');
			await expect(page.getByTestId('temporal-canvas')).toBeVisible();
			// Whatever the page's rate: a frame the clock names that is decoded is the one drawn at that animation frame,
			// and it holds the moment the clock said, nothing added to it. How that moment follows the element's time is the
			// clock's, held by its unit tests on the readings Chromium gives (`clock.test.ts`).
			expect(drawnOffTheClock(seen), `${name} place ${place} at ${rate}×`).toEqual([]);
			expect(toldOtherThanSaid(seen), `${name} place ${place} at ${rate}×`).toEqual([]);
			// A play is judged from the clock's first word on, which half a second is long enough for.
			if (place < 3) expect(steady(seen).filter((s) => s.said === null)).toEqual([]);
			// Paused: once the pause has landed (on the frame heard), the frame drawn is FFmpeg's frame at its own time.
			await settled(page);
			const state = await filmState(page);
			const n = await drawnNumber(page);
			expect(state.shown?.pts, `${name} place ${place}`).toBe(state.drawn.at(-1));
			expect(n, `${name} place ${place}`).toBe(numberAt(truth, state.shown?.seconds ?? -1));
			const at = order.indexOf(n ?? -1);
			// A step on and back gives its neighbours in presentation order.
			if (at + 1 < order.length && at > 0) {
				await step(page, 1);
				expect(await drawnNumber(page)).toBe(order[at + 1]);
				await step(page, -1);
				await step(page, -1);
				expect(await drawnNumber(page)).toBe(order[at - 1]);
				await step(page, 1);
				expect(await drawnNumber(page)).toBe(n);
			}
			// Paused, the element's clock is inside the frame shown, so playing again starts on it.
			const paused = await filmState(page);
			const clock = await page
				.getByTestId('film-clock')
				.evaluate((el: HTMLMediaElement) => el.currentTime);
			const shownAt = paused.shown?.seconds ?? Number.NaN;
			expect(clock, `${name} place ${place}`).toBeGreaterThanOrEqual(shownAt);
			expect(clock, `${name} place ${place}`).toBeLessThan(
				shownAt + (paused.shown?.duration ?? 0) / paused.resolution,
			);
			// On its last frame there is nothing after it to play on to.
			if (at + 1 >= order.length) continue;
			const drawnBefore = paused.drawn.length;
			await page.keyboard.press(' ');
			await expect
				.poll(async () => (await filmState(page)).drawn.length)
				.toBeGreaterThan(drawnBefore);
			await page.keyboard.press(' ');
			const next = (await filmState(page)).drawn[drawnBefore] ?? Number.NaN;
			// The next frame drawn is after it, never it again or one before: which one depends on when the first animation
			// frame after the press comes.
			const nextNumber = numberAt(truth, next / paused.resolution);
			expect(order.indexOf(nextNumber ?? -1), `${name} place ${place} at ${rate}×`).toBeGreaterThan(
				at,
			);
		}
	});
}

test('a 1080p film’s refill after an open and after a jump late in a group is fed to its decoder within the bytes an animation frame may be fed', async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	await signIn(context, person('Annotator'));
	await open(page, 'hd.mp4', '1/30');
	// Three seconds on: frame 90, 30 frames into the group keyed 60, every frame from the open's on decoded to reach it.
	for (let i = 0; i < 3; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect
		.poll(async () => (await filmState(page)).shown?.seconds ?? -1, { timeout: 60_000 })
		.toBeCloseTo(3, 2);
	const { maxFedBytesPerFrame, feedBound, stats } = await settled(page);
	expect(stats.outputs).toBeGreaterThanOrEqual(90);
	expect(maxFedBytesPerFrame).toBeGreaterThan(0);
	expect(maxFedBytesPerFrame).toBeLessThanOrEqual(feedBound);
});

test('a long jump to a frame late in its group draws no frame on the way but one within 3 frames of it, keeps the old frame meanwhile, says it is decoding after 400 ms, and stops saying so when playing starts', async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	await signIn(context, person('Annotator'));
	const served = await open(page, 'jump.mp4', '1/30', 256 * 1024);
	// Frame 55, so the jump lands on 955: late in its group (keyframes every 60), 55 frames decoded on the way to it.
	await step(page, 55);
	const before = (await filmState(page)).drawn.length;
	// Each read the jump needs now takes a second: more than the 400 ms the spinner waits, and few enough reads (the
	// keyframe, its group) to land well inside the test's time on a loaded host.
	served.readDelay = 1000;
	// One press: the element's clock put inside frame 925, then a second on by the key, so the app seeks frame 955 alone
	// and nothing on the way.
	await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => {
		el.currentTime = 925.5 / 30;
	});
	const asked = served.requests.length;
	await page.keyboard.press('Shift+ArrowRight');
	expect(await drawnNumber(page)).toBe(55);
	await expect(page.getByTestId('frame-waiting')).toBeVisible();
	expect(await drawnNumber(page)).toBe(55);
	await expect.poll(() => drawnNumber(page), { timeout: 60_000 }).toBe(955);
	// The jump's bytes are read where it lands, never read on to from where reading had got to: every request since the
	// press starts at or after frame 900's keyframe (its first byte, read with PyAV), while the frames before the jump end
	// within the file's first 0.5 MiB.
	const starts = served.requests
		.slice(asked)
		.filter((r) => !r.media)
		.map((r) => r.from);
	expect(starts.length).toBeGreaterThan(0);
	expect(starts.filter((from) => from < KEYFRAME_900)).toEqual([]);
	await expect(page.getByTestId('frame-waiting')).toBeHidden();
	const drawn = await drawnSince(page, before);
	expect(drawn.length).toBeGreaterThan(0);
	expect(drawn.every((n) => Math.abs(n - 955) <= 3)).toBe(true);
	// Back twenty seconds, into bytes not read yet, and played while that read waits: the spinner goes with the press,
	// and the frame drawn is the clock's.
	served.readDelay = 1500;
	for (let i = 0; i < 20; i += 1) await page.keyboard.press('Shift+ArrowLeft');
	await expect(page.getByTestId('frame-waiting')).toBeVisible();
	served.readDelay = 0;
	await page.keyboard.press(' ');
	await expect(page.getByTestId('frame-waiting')).toBeHidden();
	const seen = await watchPlaying(page, 1500);
	await page.keyboard.press(' ');
	expect(drawnOffTheClock(seen)).toEqual([]);
});

test('a film played while a jump into a stretch not read yet waits for its frame plays on from there, its picture moving with the sound', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// A WebM file names its frames only where its bytes are read: with few bytes an answer and few frames held, the
	// stretch jumped to is still to be read when the film is played.
	await ringOf(page, 8);
	const served = await open(page, 'uneven.webm', '1/1000', 32 * 1024);
	await settled(page);
	served.readDelay = 1500;
	const asked = served.requests.length;
	await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => {
		el.currentTime = 3;
	});
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press(' ');
	expect(served.requests.slice(asked).filter((r) => !r.media)).toEqual([]);
	served.readDelay = 0;
	// The picture past the frame jumped to while the sound still plays (once the film has ended, its last frame shows
	// whatever stood there before).
	const sound = page.getByTestId('film-clock');
	await expect
		.poll(
			async () => [
				((await filmState(page)).shown?.seconds ?? 0) > 4.5,
				await sound.evaluate((el: HTMLMediaElement) => el.paused),
			],
			{ timeout: 15_000 },
		)
		.toEqual([true, false]);
	expect(served.requests.slice(asked).filter((r) => !r.media)).not.toEqual([]);
});

test('on a film still being read, seconds pressed quickly add up past a jump that has landed meanwhile, the film left before its last jump lands opens where that went, and one played and stopped before a frame there has come stands there', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await ringOf(page, 8);
	const served = await open(page, 'uneven.webm', '1/1000', 32 * 1024);
	await settled(page);
	const clock = (): Promise<number> =>
		page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.currentTime);
	/** `n` seconds on, or back, pressed at once while each read of the film takes a second and a half. */
	const press = async (n: number): Promise<void> => {
		served.readDelay = 1500;
		for (let i = 0; i < Math.abs(n); i += 1)
			await page.keyboard.press(n < 0 ? 'Shift+ArrowLeft' : 'Shift+ArrowRight');
	};
	// To 3 s, on to 5 before that has landed, and once it has, on to 6, left there at once.
	await press(3);
	await expect.poll(clock).toBeGreaterThanOrEqual(0.9);
	await press(2);
	await expect.poll(clock).toBeGreaterThanOrEqual(2.9);
	await press(1);
	await page.reload();
	served.readDelay = 0;
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect.poll(clock).toBeCloseTo(6, 0);
	await frameDrawn(page);
	await settled(page);

	await press(-4);
	await page.keyboard.press(' ');
	await expect.poll(async () => (await filmState(page)).plays).toBe(1);
	expect((await filmState(page)).shown?.seconds).toBeGreaterThan(3);
	await page.keyboard.press(' ');
	served.readDelay = 0;
	await expect.poll(async () => (await filmState(page)).shown?.seconds).toBeLessThan(3);
	expect(await clock()).toBeLessThan(3);
	expect(await clock()).toBeGreaterThan(1.8);
});

test('a region of a film ended or played while a jump waits for its frame ends where that goes, and is played from its own start', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await ringOf(page, 8);
	const region = labelRow({
		id: 'r1',
		shape_type: 'segment',
		label: 'boat',
		time_start: 300,
		time_end: 1000,
		time_base_den: 1000,
	});
	const served = await open(page, 'uneven.webm', '1/1000', 32 * 1024, [region]);
	await page.keyboard.press('n');
	const status = page.getByTestId('temporal-status');
	await expect(status).toContainText('· boat');
	await settled(page);
	served.readDelay = 1500;
	for (let i = 0; i < 5; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press(']');
	await expect(status).toHaveText(/^\s*Region 0:00\.3\d*–0:05\.3\d* · boat\s*$/);
	await page.keyboard.press('Shift+ ');
	await expect.poll(async () => (await filmState(page)).plays).toBe(1);
	expect(
		await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.currentTime),
	).toBeLessThan(2);
	served.readDelay = 0;
});

test('uneven.webm: 100 steps on and 100 back over uneven frame times, some cold, land on the frame they started from', async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await signIn(context, person('Annotator'));
	// A ring of 8 frames, so stepping back soon leaves it however far ahead the decoder had got between two presses.
	await ringOf(page, 8);
	await open(page, 'uneven.webm', '1/1000');
	await step(page, 20);
	const start = await drawnNumber(page);
	await step(page, 100);
	await step(page, -100);
	expect(await drawnNumber(page)).toBe(start);
	// Some of the steps were decoded, not taken from the ring: how long each took is a reading (`perf/films.ts`).
	expect((await filmState(page)).steps.some((s) => !s.inRing)).toBe(true);
});

test('a film with no sound plays and steps, on the clock of the element playing its picture’s file', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'silent.mp4', '1/30');
	expect((await filmState(page)).sound).toBe(false);
	await page.keyboard.press(' ');
	await expect.poll(() => drawnNumber(page), { timeout: 10_000 }).toBeGreaterThan(20);
	await page.keyboard.press(' ');
	const n = (await drawnNumber(page)) ?? -1;
	await step(page, 1);
	expect(await drawnNumber(page)).toBe(n + 1);
	await step(page, -2);
	expect(await drawnNumber(page)).toBe(n - 1);
});

test('the sound keeps its pitch at 0.5, 1 and 2×', async ({ page, context }) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	// The film's sound is a 1 kHz tone: its loudest frequency read from the element's own output while it plays. A
	// click first (on the playhead's frame readout, which does nothing), since a sound graph made with no activation stays
	// suspended and holds the element it is given still.
	await page.getByTestId('clock-frame').click();
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.evaluate(async () => {
		const audio = document.querySelector<HTMLAudioElement>('[data-testid="film-clock"]');
		if (!audio) throw new Error('no film clock');
		const context = new AudioContext();
		await context.resume();
		const analyser = context.createAnalyser();
		analyser.fftSize = 32768;
		// Each reading is of the last window alone, not averaged with the one read before (at another speed).
		analyser.smoothingTimeConstant = 0;
		context.createMediaElementSource(audio).connect(analyser);
		analyser.connect(context.destination);
		(globalThis as unknown as { __pitch: () => Pitch }).__pitch = () => {
			const bins = new Float32Array(analyser.frequencyBinCount);
			analyser.getFloatFrequencyData(bins);
			let best = 0;
			for (let i = 1; i < bins.length; i += 1)
				if ((bins[i] ?? -Infinity) > (bins[best] ?? -Infinity)) best = i;
			return {
				hz: (best * context.sampleRate) / analyser.fftSize,
				at: audio.currentTime,
				heard: context.currentTime,
			};
		};
	});
	const reading = () =>
		page.evaluate(() => (globalThis as unknown as { __pitch: () => Pitch }).__pitch());
	const pitch: Record<string, number> = {};
	for (const rate of [0.5, 1, 2]) {
		for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
		await setSpeed(page, rate);
		await page.keyboard.press(' ');
		// The analyser's window is 32768 samples, 0.68 s at 48 kHz of the context's own time: read once the element has
		// played a second of the film and the context 1.2 s at this speed, so the whole window is of it.
		await expect.poll(async () => (await reading()).at, { timeout: 10_000 }).toBeGreaterThan(1);
		const from = (await reading()).heard;
		await expect.poll(async () => (await reading()).heard - from).toBeGreaterThan(1.2);
		pitch[`${rate}×`] = (await reading()).hz;
		await page.keyboard.press(' ');
	}
	for (const [rate, hz] of Object.entries(pitch))
		expect(Math.abs(hz - 1000) / 1000, `${rate}: ${hz} Hz`).toBeLessThan(0.02);
});

test('playing on past what the decoder keeps up with draws on, never stops, and is on the clock again once it keeps up', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await signIn(context, person('Annotator'));
	// A ring of 8 frames (as at 4K), 5 kept ahead, and a decoder that takes each chunk `__decodeMs` after the one before
	// (its queue counting those waiting), as a 4K film on a slow decoder does: at 100 ms, 10 frames a second of a 30 fps
	// film, so it falls further and further behind the clock. At 0 it is the browser's own decoder.
	await ringOf(page, 8);
	await page.addInitScript(() => {
		const pace = { ms: 0 };
		(globalThis as unknown as { __decodeMs: typeof pace }).__decodeMs = pace;
		const Real = VideoDecoder;
		globalThis.VideoDecoder = class extends Real {
			#waiting: EncodedVideoChunk[] = [];
			#timer: ReturnType<typeof setTimeout> | null = null;
			override get decodeQueueSize(): number {
				return super.decodeQueueSize + this.#waiting.length;
			}
			override decode(chunk: EncodedVideoChunk): void {
				this.#waiting.push(chunk);
				this.#pump();
			}
			#pump(): void {
				if (this.#timer !== null) return;
				if (pace.ms === 0) {
					for (const chunk of this.#waiting.splice(0)) super.decode(chunk);
					return;
				}
				this.#timer = setTimeout(() => {
					this.#timer = null;
					const chunk = this.#waiting.shift();
					if (chunk && this.state === 'configured') super.decode(chunk);
					this.dispatchEvent(new Event('dequeue'));
					if (this.#waiting.length > 0) this.#pump();
				}, pace.ms);
			}
			override async flush(): Promise<void> {
				while (this.#waiting.length > 0) await new Promise((done) => setTimeout(done, pace.ms));
				return super.flush();
			}
			override reset(): void {
				this.#waiting = [];
				super.reset();
			}
			override close(): void {
				this.#waiting = [];
				super.close();
			}
		};
	});
	await open(page, 'jump.mp4', '1/30');
	const pace = (ms: number) =>
		page.evaluate((ms) => {
			(globalThis as unknown as { __decodeMs: { ms: number } }).__decodeMs.ms = ms;
		}, ms);
	await pace(100);
	await page.keyboard.press(' ');
	expect((await filmState(page)).ring.slots).toBe(8);
	// Behind, frames are named before they are decoded, and the picture moves on all the same, one later frame after
	// another, near the clock and not where it fell behind. How long each takes is the page's own rate.
	const state = { timeout: 15_000 };
	await expect.poll(async () => (await filmState(page)).missed, state).toBeGreaterThan(10);
	const shown = async () => (await filmState(page)).shown?.seq ?? -1;
	for (let later = 0; later < 4; later += 1)
		await expect.poll(shown, state).toBeGreaterThan(await shown());
	const [behind] = (await watchPlaying(page, 0)).slice(-1);
	expect((behind?.named ?? 0) - (behind?.shown ?? 0)).toBeLessThan(60);
	// Keeping up again, it comes to be on the clock: the frames it names are decoded in time (none is while behind), and
	// each that is, is the one drawn. At half speed, so that a page drawing a few times a second names few past the five
	// kept ahead.
	await pace(0);
	await setSpeed(page, 0.5);
	let caught: Seen = [];
	await expect
		.poll(async () => {
			caught = (await watchPlaying(page, 1000)).filter((s) => s.named !== null);
			return caught.filter((s) => s.decoded).length / caught.length;
		}, state)
		.toBeGreaterThanOrEqual(0.5);
	await page.keyboard.press(' ');
	expect(drawnOffTheClock(caught)).toEqual([]);
});

test('a film opened where the tab left it, far from its start, shows that frame, the time strip’s view around it, and reads it on the clock, stays on the app’s decoder and plays its own frames on the clock', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	for (let i = 0; i < 8; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(240);
	await settled(page);
	const readout = await page.getByTestId('clock-frame').textContent();
	await page.reload();
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect.poll(() => drawnNumber(page)).toBe(240);
	await expect(page.getByTestId('clock-frame')).toHaveText(readout ?? '');
	// The strip's view, as long as the task's part at the film's start, is around frame 240, 8 s in.
	await expect(page.getByTestId('time-strip')).toHaveAttribute('data-view', /^4\.\d\d-8\.\d\d$/);
	// The clock element has read its media where it was put, far from the file's start.
	await expect
		.poll(() => page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.readyState))
		.toBeGreaterThanOrEqual(3);
	await page.keyboard.press(' ');
	const seen = await watchPlaying(page, 1500);
	await page.keyboard.press(' ');
	await expect(frame(page)).toHaveAttribute('data-path', 'decoded');
	expect(drawnOffTheClock(seen)).toEqual([]);
	expect(toldOtherThanSaid(seen)).toEqual([]);
	// Opened far from its start, it plays on there: from half a second on, every frame named is past where it began.
	const later = steady(seen);
	expect(later.length).toBeGreaterThan(10);
	expect(later.every((s) => (s.told ?? 0) > s.from)).toBe(true);
});

test('paused, stepped back and played again at once, it plays on from the frame stepped to', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	await page.keyboard.press(' ');
	await expect.poll(() => drawnNumber(page), { timeout: 10_000 }).toBeGreaterThan(30);
	await page.keyboard.press(' ');
	const paused = await landed(page);
	const from = (await filmState(page)).drawn.length;
	// Back a frame and on again, inside the clock's hold: it was told of the pause, so it starts from where it was put.
	await page.keyboard.press('ArrowLeft');
	await expect.poll(() => drawnNumber(page)).toBe((paused ?? 0) - 1);
	await page.keyboard.press(' ');
	await expect.poll(async () => (await filmState(page)).drawn.length).toBeGreaterThan(from + 2);
	await page.keyboard.press(' ');
	const numbers = await drawnSince(page, from);
	expect(numbers[0]).toBe((paused ?? 0) - 1);
	expect(numbers[1]).toBe(paused);
});

for (const [name, base, n] of [
	['uneven.webm', '1/30', 2],
	['delayed.mp4', '1/30', 37],
] as const) {
	test(`${name}: a keyframe placed on a frame is saved at the unit of the item’s base nearest FFmpeg’s time for it, and going to it shows that frame`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Annotator'));
		await open(page, name, base);
		await step(page, n);
		const drawn = await drawnNumber(page);
		const truth = truthOf(name).frames.find((f) => f.number === drawn);
		if (!truth) throw new Error(`${name} has no frame ${drawn}`);
		const box = await frame(page).boundingBox();
		if (!box) throw new Error('the frame has no box');
		await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
		await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.7, { steps: 4 });
		await page.mouse.up();
		await page.keyboard.press('2');
		// Away by ten frames and back by the transport's Previous keyframe, the box still selected: its frame again.
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		await step(page, 10);
		await page.getByRole('button', { name: 'Previous keyframe', exact: true }).click();
		await expect.poll(() => drawnNumber(page)).toBe(drawn);
		const save = page.waitForRequest(
			(r) => r.method() === 'POST' && r.url().includes('/api/annotations/'),
		);
		await page.keyboard.press('Control+s');
		const body = (await save).postDataJSON() as { inserts: { time_start: number }[] };
		const [num, den] = base.split('/').map(Number) as [number, number];
		expect(body.inserts.map((r) => r.time_start)).toEqual([Math.round((truth.time * den) / num)]);
	});
}

test('a film its decoder cannot read past its first group says so on the stage and goes on with the element’s path from where it was', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'broken.mp4', '1/30');
	await step(page, 3);
	// Two seconds on is the group whose keyframe is noise.
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		/^Frames are approximate for this video: the browser’s decoder stopped \(.+\)\.$/,
	);
	// The element's path opens where the decoder was.
	await expect
		.poll(() =>
			frame(page)
				.locator('video')
				.evaluate((el: HTMLVideoElement) => el.currentTime),
		)
		.toBeGreaterThan(1.9);
});

test('a read the link cannot be signed again for says so on the stage, and the element’s path takes the film', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(403, /\/api\/signed-media\//, 'the test lets every link lapse');
	consoleGuard.allowRefusal(503, /\/api\/signed-media$/, 'the test refuses to sign a link');
	await signIn(context, person('Annotator'));
	const served = await open(page, 'jump.mp4', '1/30', 256 * 1024);
	served.expire();
	await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, (route) =>
		route.fulfill({ status: 503, json: { detail: 'the viewer could not sign the media' } }),
	);
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		/^Frames are approximate for this video: the file could not be read \(.+\)\.$/,
	);
});

test('a frame the decoder never gives is passed by playing after at most two restarts, and a step onto it gives up after two, saying so, every edit not yet saved drawn on the new stage and saved from it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// Frame 100 of the film (its time, 100 × 512 units) never comes out of the decoder; each start of a decoder (a
	// `configure`) is counted.
	await page.addInitScript(() => {
		const Real = VideoDecoder;
		const counts = { configured: 0 };
		(globalThis as unknown as { __decoders: typeof counts }).__decoders = counts;
		globalThis.VideoDecoder = class extends Real {
			constructor(init: VideoDecoderInit) {
				super({
					...init,
					output: (image) => {
						if (image.timestamp === 51200) image.close();
						else init.output(image);
					},
				});
			}
			override configure(config: VideoDecoderConfig): void {
				counts.configured += 1;
				super.configure(config);
			}
		};
	});
	const saved = (id: string, x: number): ReturnType<typeof labelRow> =>
		labelRow({
			id,
			x,
			y: 50,
			width: 40,
			height: 40,
			label: 'boat',
			time_start: 70,
			time_end: 70,
			time_base_den: 30,
		});
	await open(page, 'bframes.mp4', '1/30', undefined, [
		saved('classed', 20),
		saved('moved', 80),
		saved('removed', 160),
	]);
	for (let i = 0; i < 3; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(90);
	await settled(page);
	const configured = () =>
		page.evaluate(
			() => (globalThis as unknown as { __decoders: { configured: number } }).__decoders.configured,
		);
	// Playing across it, the clock does not wait: it is passed after at most two restarts, and the film plays on.
	let before = await configured();
	await page.keyboard.press(' ');
	await expect.poll(() => drawnNumber(page), { timeout: 10_000 }).toBeGreaterThan(110);
	await page.keyboard.press(' ');
	expect((await configured()) - before).toBeLessThanOrEqual(2);
	expect((await filmState(page)).failure).toBeNull();
	// Paused at frame 70, everything a person can do to a shape is done and left unsaved: a saved box given another class,
	// one moved, one removed, and one drawn.
	for (let i = 0; i < 2; i += 1) await page.keyboard.press('Shift+ArrowLeft');
	await settled(page);
	await step(page, 70 - ((await drawnNumber(page)) ?? 0));
	expect(await drawnNumber(page)).toBe(70);
	/** The page's pixel of the picture's pixel (x, y): `drawnNumber` leaves the picture unscaled, `AT` into its canvas. */
	const at = async (x: number, y: number): Promise<{ x: number; y: number }> => {
		const box = await frame(page).getByTestId('image-stage-picture').boundingBox();
		if (!box) throw new Error('the picture has no box');
		return { x: Math.round(box.x) + AT.x + x, y: Math.round(box.y) + AT.y + y };
	};
	const drag = async (x0: number, y0: number, x1: number, y1: number): Promise<void> => {
		const from = await at(x0, y0);
		const to = await at(x1, y1);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 4 });
		await page.mouse.up();
	};
	const press = async (x: number, y: number): Promise<void> => {
		const p = await at(x, y);
		await page.mouse.click(p.x, p.y);
	};
	const draw = async (x: number): Promise<void> => {
		await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
		await drag(x, 120, x + 30, 160);
		await page.keyboard.press('2');
		await page.getByRole('button', { name: 'Back to list' }).click();
	};
	/** What the picture shows on the left edge of each box, where it was read and where it was put, nothing selected. */
	const edges = async (): Promise<Record<string, Rgb>> => {
		await page.mouse.move(0, 0);
		const read: Record<string, Rgb> = {};
		for (const [name, x, y] of [
			['classed', 20, 70],
			['moved from', 80, 70],
			['moved to', 90, 80],
			['removed', 160, 70],
			['drawn', 20, 140],
		] as const) {
			const p = await at(x, y);
			read[name] = await pixelAt(page, p.x, p.y);
		}
		return read;
	};
	const apart = (a: Rgb, b: Rgb): number => Math.max(...a.map((c, i) => Math.abs(c - b[i]!)));
	const far = (a: Record<string, Rgb>, b: Record<string, Rgb>): string[] =>
		Object.keys(a).filter((name) => apart(a[name]!, b[name]!) > 40);
	const read = await edges();
	await press(35, 70);
	await page.keyboard.press('2');
	await page.keyboard.press('Escape');
	await press(95, 70);
	await drag(95, 70, 105, 80);
	await page.keyboard.press('Escape');
	await press(175, 70);
	await page.keyboard.press('Delete');
	await draw(20);
	await expect.poll(async () => far(read, await edges())).toEqual(Object.keys(read));
	const edited = await edges();
	const keyframes = page.getByTestId('time-strip').locator('[data-row="objects"]');
	await expect(keyframes).toHaveAttribute('data-markers', '1');
	let reads = 0;
	page.on('request', (r) => {
		if (r.method() === 'GET' && r.url().includes('/api/annotations/')) reads += 1;
	});
	// A step onto the frame that never comes waits for it: two restarts, then the film is shown by the element from there.
	before = await configured();
	for (let i = 70; i < 100; i += 1) await page.keyboard.press('ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element', { timeout: 10_000 });
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		'Frames are approximate for this video: the frame at 3.333 s did not come out of the decoder.',
	);
	expect((await configured()) - before).toBeLessThanOrEqual(2);
	// The stage is made again for the element, on the frame it was on, the work not read again, and takes a box as the
	// one before it did.
	await expect(frame(page).getByTestId('image-stage')).toHaveAttribute('aria-busy', 'false');
	await expect(page.getByTestId('clock-frame')).toHaveText('frame 100');
	await expect(keyframes).toHaveAttribute('data-markers', '1');
	await expect.poll(() => drawnNumber(page)).toBe(100);
	await draw(200);
	// Back on frame 70, the new stage draws each of them as it was left.
	await page.keyboard.press('Shift+ArrowLeft');
	await expect.poll(() => drawnNumber(page)).toBe(70);
	await expect.poll(async () => far(edited, await edges())).toEqual([]);
	expect(reads).toBe(0);
	const save = page.waitForRequest(
		(r) => r.method() === 'POST' && r.url().includes('/api/annotations/'),
	);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		inserts: { time_start: number }[];
		edits: { id: string }[];
		geometry: { id: string }[];
		deletes: string[];
	};
	expect(body.inserts.map((r) => r.time_start)).toEqual([70, 100]);
	expect(body.edits.map((e) => e.id)).toEqual(['classed']);
	expect(body.geometry.map((g) => g.id)).toEqual(['moved']);
	expect(body.deletes).toEqual(['removed']);
});

test('a film that fails after it loaded, its item taken by someone else then, is not opened anew: the box not yet saved stays, and the work is not read again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(403, /\/api\/signed-media\//, 'the test refuses the element its film');
	const who = person('Annotator');
	await signIn(context, who);
	await open(page, 'broken.mp4', '1/30');
	const box = await frame(page).boundingBox();
	if (!box) throw new Error('the frame has no box');
	await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
	await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.35);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.55, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.press('2');
	const objects = page.getByTestId('time-strip').locator('[data-row="objects"]');
	await expect(objects).toHaveAttribute('data-markers', '1');
	let reads = 0;
	page.on('request', (r) => {
		if (r.method() === 'GET' && r.url().includes('/api/annotations/')) reads += 1;
	});
	// Its decoder gives up two seconds on, and the element that takes over is refused the file.
	await page.route('**/api/viewer/api/signed-media/*', (route) =>
		route.request().resourceType() === 'media'
			? route.fulfill({ status: 403, json: { detail: 'the media URL expired' } })
			: route.fallback(),
	);
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(page.getByTestId('canvas-failure')).toBeVisible();

	const taken = await page.request.post(
		`${EDGE}/api/viewer/__taken?${new URLSearchParams({ sub: who.sub, task: 'films-t1' })}`,
	);
	expect(taken.ok()).toBe(true);
	await expect(page.getByText('the ones you had not saved cannot be saved')).toBeVisible();
	await expect(page.getByTestId('canvas-failure')).toBeVisible();
	await expect(objects).toHaveAttribute('data-markers', '1');
	expect(reads).toBe(0);
});

test('open groups: a jump decodes from where the browser can start, and the leading frames before a keyframe are their own', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'open-gop.mp4', '1/30');
	// Straight to 2 s: further than the next group, so the decoder starts again.
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(60);
	for (const n of [59, 58, 57]) {
		await step(page, -1);
		expect(await drawnNumber(page)).toBe(n);
	}
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(117);
	await step(page, 1);
	expect(await drawnNumber(page)).toBe(118);
	expect((await filmState(page)).failure).toBeNull();
});

test('a burst of one-frame groups after a long group does not lose the long group’s frames', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'keyframes.mp4', '1/30');
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(60);
	await step(page, 30);
	await page.keyboard.press('Shift+ArrowLeft');
	await expect.poll(() => drawnNumber(page)).toBe(60);
	await step(page, -2);
	expect(await drawnNumber(page)).toBe(58);
	expect((await filmState(page)).failure).toBeNull();
});

test('two quick steps across a group not read yet are two steps', async ({ page, context }) => {
	await signIn(context, person('Annotator'));
	await open(page, 'jump.mp4', '1/30', 256 * 1024);
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(60);
	await settled(page);
	await page.keyboard.press('ArrowLeft');
	await page.keyboard.press('ArrowLeft');
	await expect.poll(() => drawnNumber(page)).toBe(58);
});

test('trimmed.mp4: the frames its edit list trims are never shown: a step back from its first frame stays on it, and Home shows it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'trimmed.mp4', '1/30');
	const first = truthOf('trimmed.mp4').frames[0]?.number;
	expect(await drawnNumber(page)).toBe(first);
	await page.keyboard.press('ArrowLeft');
	expect(await landed(page)).toBe(first);
	await step(page, 10);
	// Home on the scrubber: the start of the film, its first frame shown.
	await page.getByRole('slider', { name: /^Seek in the / }).focus();
	await page.keyboard.press('Home');
	await expect.poll(() => drawnNumber(page)).toBe(first);
});

test('a link that lapses while the film is paused is signed again before anything reads through it: the clock element holds one that serves, at the speed chosen, each link signed for it swapped in once, and the steps and the playing after it are refused nothing', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await signIn(context, person('Annotator'));
	const served = await serveTestFilm(page, 'jump.mp4', '1/30', { chunk: 256 * 1024, lifetime: 12 });
	// Each link the clock element is given, and each signing of the film's media.
	await page.addInitScript(() => {
		const given: string[] = [];
		Object.assign(globalThis, { __clockLinks: given });
		new MutationObserver(() => {
			const src = document.querySelector('[data-testid="film-clock"]')?.getAttribute('src');
			if (src && given.at(-1) !== src) given.push(src);
		}).observe(document, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ['src'],
		});
	});
	let signed = 0;
	page.on('request', (request) => {
		if (
			request.method() === 'POST' &&
			request.url().endsWith('/api/signed-media') &&
			(request.postData() ?? '').includes('"media"')
		)
			signed += 1;
	});
	const given = () =>
		page.evaluate(() => (globalThis as unknown as { __clockLinks: string[] }).__clockLinks.length);
	await page.goto(FILM_TASK);
	await frameDrawn(page);
	await setSpeed(page, 2);
	await settled(page);
	const before = { signed, given: await given() };
	const clock = page.getByTestId('film-clock');
	// Paused past the life of the link the clock element held: until the store refuses it.
	const pausedOn = await clock.evaluate((el) => new URL((el as HTMLMediaElement).src).pathname);
	await expect
		.poll(() => served.serves(pausedOn), {
			timeout: 20_000,
			message: 'the link held at the pause lapsed',
		})
		.toBe(false);
	const held = await clock.evaluate((el) => new URL((el as HTMLMediaElement).src).pathname);
	expect(served.serves(held)).toBe(true);
	// Every link signed for it meanwhile was swapped in, once each.
	const swaps = (await given()) - before.given;
	expect(swaps).toBeGreaterThan(0);
	expect(signed - before.signed).toBe(swaps);
	// The speed chosen survives each fresh source's load.
	expect(await clock.evaluate((el) => (el as HTMLMediaElement).playbackRate)).toBe(2);
	await expect(page.getByRole('button', { name: /^Playback speed 2×/ })).toBeVisible();
	// Thirty seconds on, in bytes the demuxer has not read yet, then played a second.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page), { timeout: 20_000 }).toBe(900);
	// The clock inside the frame shown.
	await expect
		.poll(() => clock.evaluate((el) => (el as HTMLMediaElement).currentTime))
		.toBeGreaterThanOrEqual(30);
	expect(await clock.evaluate((el) => (el as HTMLMediaElement).currentTime)).toBeLessThan(
		30 + 1 / 30,
	);
	await page.keyboard.press(' ');
	await expect
		.poll(() => clock.evaluate((el) => (el as HTMLMediaElement).currentTime), { timeout: 10_000 })
		.toBeGreaterThan(31);
	await page.keyboard.press(' ');
	// The console guard holds the console clean: a refused read is an error there.
	expect(served.requests.filter((r) => r.status !== 206)).toEqual([]);
});
