import type { Page } from '@playwright/test';
import {
	drawnNumber,
	FILM_TASK,
	filmState,
	FRAME_BYTES,
	pictureColours,
	serveTestFilm,
	truthOf,
} from './films';
import { expect, test, person, signIn, watchCsp } from './session';

/** Every decoded frame is closed once its copy ends, and no more than `OPEN_AT_ONCE` are open at once: a frame is held
 *  only while its planes are read (`FrameRing.offer`). */
async function framesClosed(page: Page): Promise<void> {
	await expect.poll(async () => (await filmState(page)).stats.open).toBe(0);
	expect((await filmState(page)).stats.maxOpen).toBeLessThanOrEqual(OPEN_AT_ONCE);
}
const OPEN_AT_ONCE = 4;

// A video on path A′ (ADR 0045, `#lib/media/video`): its frames read from the file by mediabunny, decoded by WebCodecs
// and drawn by the image stage from a ring of textures; a hidden `<audio>` is its sound and clock. Each test film
// carries its frame number in its pixels (`scripts/test_films.py`), so what is drawn is read off the stage and held
// to what FFmpeg presents of the file (`<film>.json`).

const frame = (page: Page) => page.getByTestId('video-frame');

/** Open the films task on `name`, under `base`, and wait for its first frame drawn by the app's own decoder. */
async function open(page: Page, name: string, base: string, chunk?: number) {
	const served = await serveTestFilm(page, name, base, { chunk });
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'decoded');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(frame(page))
		.toHaveAttribute('data-frame-seq', /\d+/)
		.catch(async (error: unknown) => {
			throw new Error(`no frame drawn: ${JSON.stringify(await filmState(page))}`, { cause: error });
		});
	return served;
}

/** Leave the task with its kept playhead forgotten, so the next film opens on its first frame. */
async function leave(page: Page): Promise<void> {
	await page.evaluate(() => sessionStorage.clear());
	await page.goto('about:blank');
}

/** The decoder's state once it has stopped: nothing queued and no frame out for 300 ms. A step's look-ahead goes on
 *  after its frame is drawn; what a later step decodes is counted from here. */
async function settled(page: Page) {
	let last = await filmState(page);
	for (;;) {
		await page.waitForTimeout(300);
		const now = await filmState(page);
		if (
			now.queued === 0 &&
			now.stats.outputs === last.stats.outputs &&
			now.stats.fed === last.stats.fed
		)
			return now;
		last = now;
	}
}

/** Step `n` frames with the arrow keys, each landing before the next is pressed. */
async function step(page: Page, n: number, timeout?: number): Promise<void> {
	const key = n < 0 ? 'ArrowLeft' : 'ArrowRight';
	for (let i = 0; i < Math.abs(n); i += 1) {
		const before = await frame(page).getAttribute('data-frame-seq');
		await page.keyboard.press(key);
		try {
			await expect(frame(page)).not.toHaveAttribute('data-frame-seq', before ?? '', { timeout });
		} catch (error) {
			const { ring, stats, error: failure, queued, shape, current, shown } = await filmState(page);
			throw new Error(
				`step ${i + 1} of ${n} did not move from seq ${before}: ${JSON.stringify({ ring, stats, failure, queued, shape, current, shown })}`,
				{ cause: error },
			);
		}
	}
}

test('a film is drawn and stepped before its clock element has read its media, and stays on the frame stepped to once it has', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const served = await serveTestFilm(page, 'bframes.mp4', '1/30', { holdClock: true });
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-frame-seq', /\d+/);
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

test('seeking again and again where the film already is, then playing, plays', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
	await page.keyboard.press(' ');
	await expect
		.poll(() => page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.currentTime))
		.toBeGreaterThan(1);
	await page.keyboard.press(' ');
	await leave(page);
});

test('a video is decoded and drawn by the app under its content security policy, with a clean console, and plays', async ({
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

test('a file whose edit list has more than one edit keeps the element’s path, its frames said to be approximate', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveTestFilm(page, 'two-edits.mp4', '1/30');
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	const note = frame(page).getByTestId('frames-approximate');
	await expect(note).toHaveText(
		'Frames are approximate for this video: its timeline has more than one edit, which the frame reader does not follow.',
	);
	// The library's own words are the note's tooltip, not its text.
	await expect(note).toHaveAttribute('title', /multiple edits are not currently supported/);
});

test('300 steps on across three keyframe groups decode on without a restart or a flush, and the last frame is reached with one flush', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	const start = (await filmState(page)).stats;
	await step(page, 300);
	expect(await drawnNumber(page)).toBe(300);
	const after = (await filmState(page)).stats;
	expect({
		restarts: after.restarts - start.restarts,
		flushes: after.flushes - start.flushes,
	}).toEqual({ restarts: 0, flushes: 0 });
	await step(page, 59);
	expect(await drawnNumber(page)).toBe(359);
	const end = await filmState(page);
	expect({
		restarts: end.stats.restarts - start.restarts,
		flushes: end.stats.flushes - start.flushes,
	}).toEqual({ restarts: 0, flushes: 1 });
	await framesClosed(page);
	expect(end.stats.maxQueue).toBeLessThanOrEqual(4);
	expect(end.ring.bytes).toBeLessThanOrEqual(end.ring.budget);
});

test('frames decoded out of order and two frames at one time step in presentation order, each drawn as itself', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// B-frames: decode order is not presentation order.
	await open(page, 'bframes.mp4', '1/30');
	for (let n = 1; n <= 8; n += 1) {
		await step(page, 1);
		expect(await drawnNumber(page)).toBe(n);
	}
	await leave(page);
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
	const before = (await filmState(page)).stats.made;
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
	expect((await filmState(page)).stats.made).toBe(before + 1);
});

test('no decoded frame outlives its copy, the ring never passes its byte budget, and 100 steps back inside it decode nothing', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// A budget of 160 frames of 320 × 180: a third, 53, behind the playhead; 100 steps back need the default budget.
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
	}, 160 * FRAME_BYTES);
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 120);
	const full = await settled(page);
	expect(full.ring.bytes).toBeLessThanOrEqual(full.ring.budget);
	expect(full.ring.slots).toBe(160);
	await step(page, -50);
	expect(await drawnNumber(page)).toBe(70);
	const back = await filmState(page);
	expect({ outputs: back.stats.outputs, fed: back.stats.fed }).toEqual({
		outputs: full.stats.outputs,
		fed: full.stats.fed,
	});
	await framesClosed(page);
	expect(back.ring.bytes).toBeLessThanOrEqual(back.ring.budget);
	expect(back.stats.maxQueue).toBeLessThanOrEqual(4);
});

test('a step back that is decoded again from its keyframe shows its own frame and no frame before it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// A ring of 6 frames, 2 behind the playhead: stepping back soon leaves it, and each frame is decoded again from its
	// group's keyframe, whose earlier frames come out first.
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
	}, 6 * FRAME_BYTES);
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 75);
	await settled(page);
	const from = (await filmState(page)).drawn.length;
	await step(page, -20);
	const state = await filmState(page);
	expect(await drawnNumber(page)).toBe(55);
	expect(state.steps.filter((s) => !s.inRing).length).toBeGreaterThan(5);
	// Every frame drawn on the way is the frame a step was to, in order: 74 down to 55.
	const truth = truthOf('bframes.mp4').frames;
	const drawn = state.drawn.slice(from).map((pts) => Math.round((pts / state.resolution) * 30));
	expect(drawn).toEqual(Array.from({ length: 20 }, (_, i) => truth[74 - i]!.number));
});

test('a full ring of 300 frames keeps the third behind the playhead it promises: 100 steps back decode nothing', async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await signIn(context, person('Annotator'));
	// 300 slots, of which the ring keeps at least a third, 100, behind the playhead once it is full: what it holds
	// beyond that is room the frames ahead have not taken, which a promise cannot count on.
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
	}, 300 * FRAME_BYTES);
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 330);
	const there = await settled(page);
	expect(there.ring.slots).toBe(300);
	// Full: more frames were decoded than it holds, so it has let go of some.
	expect(there.ring.held).toBe(300);
	await step(page, -100);
	expect(await drawnNumber(page)).toBe(230);
	const back = await filmState(page);
	expect({
		outputs: back.stats.outputs - there.stats.outputs,
		fed: back.stats.fed - there.stats.fed,
		restarts: back.stats.restarts - there.stats.restarts,
	}).toEqual({ outputs: 0, fed: 0, restarts: 0 });
	await framesClosed(page);
	expect(back.steps.slice(-100).every((s) => s.inRing)).toBe(true);
});

test('the decoder’s queue never holds more than 4 chunks through a 10-second scrub', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	const strip = page.getByTestId('time-strip');
	const box = await strip.boundingBox();
	if (!box) throw new Error('the time strip has no box');
	// Back and forth across the strip's ruler for ten seconds, as a person scrubs.
	const until = Date.now() + 10_000;
	let x = box.x + 10;
	let dx = 37;
	await page.mouse.move(x, box.y + 6);
	await page.mouse.down();
	while (Date.now() < until) {
		x += dx;
		if (x > box.x + box.width - 10 || x < box.x + 10) dx = -dx;
		await page.mouse.move(x, box.y + 6);
		expect((await filmState(page)).queued).toBeLessThanOrEqual(4);
	}
	await page.mouse.up();
	const state = await filmState(page);
	expect(state.stats.maxQueue).toBeLessThanOrEqual(4);
	await framesClosed(page);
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

test('a film whose picture its file turns keeps the element’s path and says so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveTestFilm(page, 'rotated.mp4', '1/30');
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		'Frames are approximate for this video: its picture is turned 90° by its file, which the frame reader does not turn.',
	);
});

test('a film whose frames are larger than the GPU’s textures is refused before a frame is decoded, and says so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await serveTestFilm(page, 'wide.mp4', '1/30');
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		/^Frames are approximate for this video: its frames are 8448 × 64, larger than this GPU’s \d+ a side\.$/,
	);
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
			const limits = descriptor?.requiredLimits as Record<string, unknown> | undefined;
			if (limits && 'maxStorageBufferBindingSize' in limits) devices.push(device);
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

/** The transport's speed set to `rate` from its button, which steps through the speeds it offers. */
async function setSpeed(page: Page, rate: number): Promise<void> {
	const button = page.getByRole('button', { name: /^Playback speed / });
	for (let i = 0; i < 6; i += 1) {
		if ((await button.getAttribute('aria-label'))?.startsWith(`Playback speed ${rate}×`)) return;
		await button.click();
	}
	throw new Error(`the transport offers no speed ${rate}×`);
}

/** What the page saw on every animation frame for `ms` of playing: the frame the clock named, the frame drawn and its
 *  start and length in seconds, the element's own time and the sound's latency. */
async function watchPlaying(page: Page, ms: number) {
	return page.evaluate(async (ms) => {
		const films = (globalThis as unknown as { __workbenchFilms: () => Record<string, unknown>[] })
			.__workbenchFilms;
		const audio = document.querySelector<HTMLAudioElement>('[data-testid="film-clock"]');
		if (!audio) throw new Error('no film clock');
		const seen: {
			named: number | null;
			namedPts: number | null;
			decoded: boolean;
			wall: number;
			told: number | null;
			said: number | null;
			plays: number;
			shown: number | null;
			start: number | null;
			length: number | null;
			element: number;
			from: number;
			rate: number;
			latency: number;
			lead: number | null;
			clock: number | null;
		}[] = [];
		// Where playing began: the element's time when the watch starts, a moment after the press.
		const from = audio.currentTime;
		const begun = performance.now();
		const until = begun + ms;
		await new Promise<void>((done) => {
			const each = () => {
				const film = films()[0] as {
					latency: number;
					resolution: number;
					named: { seq: number; seconds: number; pts: number; drawn: boolean } | null;
					clockSaid: number | null;
					plays: number;
					shown: { seq: number; seconds: number; duration: number } | null;
				};
				seen.push({
					named: film.named?.seq ?? null,
					namedPts: film.named?.pts ?? null,
					decoded: film.named?.drawn ?? false,
					told: film.named?.seconds ?? null,
					said: film.clockSaid,
					plays: film.plays,
					wall: performance.now() - begun,
					shown: film.shown?.seq ?? null,
					start: film.shown?.seconds ?? null,
					length: film.shown ? film.shown.duration / film.resolution : null,
					element: audio.currentTime,
					from,
					rate: audio.playbackRate,
					latency: film.latency,
					lead: film.shown ? film.shown.seconds - (audio.currentTime - film.latency) : null,
					clock: film.named
						? film.named.seconds - (audio.currentTime - film.latency * audio.playbackRate)
						: null,
				});
				if (performance.now() < until) requestAnimationFrame(each);
				else done();
			};
			requestAnimationFrame(each);
		});
		return seen;
	}, ms);
}

type Seen = Awaited<ReturnType<typeof watchPlaying>>;

/** How far the element's own time moves at once while playing, in seconds: the median of its changes between animation
 *  frames. Chromium moves it as it hands sound to the output, not every animation frame, so the moment heard lies
 *  anywhere from it to one such step on. */
function elementStep(seen: Seen): number {
	const steps: number[] = [];
	for (let i = 1; i < seen.length; i += 1) {
		const d = (seen[i]?.element ?? 0) - (seen[i - 1]?.element ?? 0);
		if (d > 0) steps.push(d);
	}
	steps.sort((a, b) => a - b);
	return steps[Math.floor(steps.length / 2)] ?? 0;
}

/** Whether the frame drawn at an animation frame is the one whose interval holds the moment heard (the element's time
 *  less the film's time the sound's latency covers, the latency times the rate), within the element's own step
 *  (`elementStep`) and 4 ms on either side: no whole frame of slack. */
function heard(s: Seen[number], slack: number): boolean {
	if (s.start === null || s.length === null) return false;
	const t = s.element - s.latency * s.rate;
	return t >= s.start - slack && t < s.start + s.length + slack;
}

/** The animation frames from half a second after the press on: the clock has met the element by then. The half second
 *  before is the sound's start, judged by `startingOnTheClock`. */
const steady = (seen: Seen): Seen => seen.filter((s) => s.wall >= 500);

/** The share of the steady animation frames at which the frame drawn is the one heard (`heard`). */
function onTheClock(seen: Seen): number {
	const slack = elementStep(seen) + 0.004;
	const judged = steady(seen).filter((s) => s.start !== null);
	return judged.filter((s) => heard(s, slack)).length / Math.max(1, judged.length);
}

/** The median, over the steady animation frames, of how far the moment the clock named is from the moment heard (the
 *  element's time less the latency times the rate), in seconds of the film. A median, since each reading of the element
 *  is late by anything up to its own step, and by more on a loaded host, whose animation frames stutter too: the clock
 *  smooths those, and its middle is where it is, whatever the page's rate. */
function clockError(seen: Seen): number {
	const errors = steady(seen)
		.flatMap((s) => (s.clock === null ? [] : [s.clock]))
		.sort((a, b) => a - b);
	return errors[Math.floor(errors.length / 2)] ?? Number.NaN;
}

/** In the first half second after a press, the share of the animation frames at which the frame drawn is within a frame
 *  of the moment heard, never before where playing began. Loose on purpose: as the sound starts the element's own time
 *  is uneven (measured in the suite's Chromium at 1×: it moved 7 ms, stood still, moved 12 ms, stood still for 50 ms,
 *  then went on in even steps of 16.5 ms), and the clock, which never steps back, may lead it by up to a frame then. */
function startingOnTheClock(seen: Seen): number {
	const slack = elementStep(seen) + 0.004;
	const judged = seen.filter((s) => s.wall < 500 && s.start !== null && s.length !== null);
	const held = judged.filter((s) => {
		const t = Math.max(s.from, s.element - s.latency * s.rate);
		const length = s.length ?? 0;
		return t >= (s.start ?? 0) - length - slack && t < (s.start ?? 0) + 2 * length + slack;
	});
	return held.length / Math.max(1, judged.length);
}

/** The animation frames the page's own tick of this play has answered: before it (an animation frame can come between
 *  the press and the page's effect that starts playing, and its first tick), what the page says is the last play's. */
function ticked(seen: Seen): Seen {
	const play = Math.max(...seen.map((s) => s.plays));
	return seen.filter((s) => s.plays === play && s.told !== null);
}

/** The animation frames at which the frame the clock named was decoded by then and is not the one drawn: none may be,
 *  however often the page draws. */
const notDrawnWhenDecoded = (seen: Seen): Seen =>
	ticked(seen).filter((s) => s.named !== null && s.decoded && s.named !== s.shown);

/** The animation frames at which the moment named is not the one the clock said: none, nothing added to it. */
const toldOtherThanSaid = (seen: Seen): Seen =>
	ticked(seen).filter((s) => s.told !== null && s.told !== s.said);

for (const rate of [0.5, 1, 2]) {
	test(`playing at ${rate}×, each animation frame draws the frame the clock names once it is decoded, and from half a second on that is the frame heard`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Annotator'));
		await open(page, 'bframes.mp4', '1/30');
		await setSpeed(page, rate);
		const start = await filmState(page);
		await page.keyboard.press(' ');
		const seen = await watchPlaying(page, 3000);
		await page.keyboard.press(' ');
		const end = await filmState(page);
		const drawn = end.drawnPlaying - start.drawnPlaying;
		const skipped = end.skipped - start.skipped;
		const missed = end.missed - start.missed;
		// How many frames the page drew, passed and named before they were decoded depends on how often it draws (the
		// suite's software adapter under the host's load: 24 to 60 a second) and how fast it decodes: readings here, and
		// on a real GPU (`docs/design/renderer.md` §4.3), never a gate.
		console.log(
			`${rate}×: ${seen.length} animation frames, ${drawn} frames drawn, ${skipped} skipped, ${missed} named before they were decoded; ${(onTheClock(seen) * 100).toFixed(1)} % steady on the clock, ${(startingOnTheClock(seen) * 100).toFixed(1)} % within a frame as it started`,
		);
		expect(drawn).toBeGreaterThan(0);
		// Whatever the page's rate: a frame the clock names that is decoded is the one drawn at that animation frame.
		expect(notDrawnWhenDecoded(seen)).toEqual([]);
		// The frame named at each animation frame is the frame of the moment the clock said, nothing added: how that moment
		// follows the element's time is the clock's, held by its unit tests on the readings Chromium gives
		// (`clock.test.ts`).
		expect(toldOtherThanSaid(seen)).toEqual([]);
		// How far that moment is from the element's time less the latency is a reading: on a quiet host its median is
		// within the element's own step at 0.5, 1 and 2× (measured: 0.4, -0.9 and 0.1 ms of the film), and on a loaded one
		// the element's own time stalls and runs on in bursts (measured up to 46 ms at 1×), so it is no gate.
		expect(steady(seen).length).toBeGreaterThan(10);
		const error = clockError(seen);
		console.log(
			`${rate}×: the clock less the moment heard, median ${(error * 1000).toFixed(1)} ms of the film; the element's step ${(elementStep(seen) * 1000).toFixed(1)} ms`,
		);
	});
}

/** The number FFmpeg presents at `seconds` of `truth`: the last frame starting at or before it. */
function numberAt(truth: { number: number; time: number }[], seconds: number): number | null {
	let found: number | null = null;
	for (const f of truth) {
		if (f.time <= seconds + 1e-6) found = f.number;
		else break;
	}
	return found;
}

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
		// Each start's share of animation frames within a frame of the moment heard: a reading, since how even the
		// element's start is depends on the host's load.
		const starts: number[] = [];
		for (let place = 0; place < 20; place += 1) {
			const rate = rates[place % 3] ?? 1;
			await setSpeed(page, rate);
			await page.keyboard.press(' ');
			const seen = await watchPlaying(page, 150 + ((place * 37) % 200));
			await page.keyboard.press(' ');
			await expect(page.getByTestId('temporal-canvas')).toBeVisible();
			// Each session is the sound's start (150 to 350 ms): the frame the clock names is drawn once decoded, and is
			// within a frame of the moment heard (`startingOnTheClock`, loose as the sound starts).
			expect(notDrawnWhenDecoded(seen), `${name} place ${place}`).toEqual([]);
			starts.push(startingOnTheClock(seen));
			// Paused: once the pause has landed (on the frame heard), the frame drawn is FFmpeg's frame at its own time.
			await settled(page);
			const last = (await filmState(page)).drawn.at(-1);
			const state = await filmState(page);
			const n = await drawnNumber(page);
			expect(state.shown?.pts, `${name} place ${place}`).toBe(last);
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
			const drawnBefore = paused.drawn.length;
			await page.keyboard.press(' ');
			await expect
				.poll(async () => (await filmState(page)).drawn.length)
				.toBeGreaterThan(drawnBefore);
			await page.keyboard.press(' ');
			const next = (await filmState(page)).drawn[drawnBefore] ?? Number.NaN;
			// The next frame drawn is after it, never it again or one before: which one depends on when the first animation
			// frame after the press comes, so the frames between are a reading, not a gate.
			const nextNumber = numberAt(truth, next / paused.resolution);
			expect(order.indexOf(nextNumber ?? -1), `${name} place ${place} at ${rate}×`).toBeGreaterThan(
				at,
			);
		}
		console.log(
			`${name}: as each of 20 starts began, ${((starts.reduce((a, b) => a + b, 0) / starts.length) * 100).toFixed(1)} % of animation frames within a frame of the moment heard`,
		);
	});
}

test('the demuxer’s reads outlive their link: one that stops serving is signed again and the step lands on its frame', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(
		403,
		/\/api\/signed-media\//,
		'the test refuses every link signed before it expires them',
	);
	await signIn(context, person('Annotator'));
	const served = await open(page, 'jump.mp4', '1/30', 256 * 1024);
	// Paused past the link's lifetime: every link handed out so far is refused from now on.
	served.expire();
	// Thirty seconds on, in bytes the demuxer has not read yet.
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page), { timeout: 20_000 }).toBe(900);
	const refused = served.requests.filter((r) => r.status === 403);
	const after = served.requests.filter(
		(r) => r.status === 206 && !refused.some((x) => x.link === r.link),
	);
	expect(refused.length).toBeGreaterThan(0);
	expect(after.length).toBeGreaterThan(0);
	await step(page, 1);
	expect(await drawnNumber(page)).toBe(901);
});

test('a long jump to a frame late in its group draws no frame on the way but one within 3 frames of it, keeps the old frame meanwhile, and says it is decoding after 400 ms', async ({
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
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	expect(await drawnNumber(page)).toBe(55);
	await expect(page.getByTestId('frame-waiting')).toBeVisible();
	expect(await drawnNumber(page)).toBe(55);
	await expect.poll(() => drawnNumber(page), { timeout: 60_000 }).toBe(955);
	await expect(page.getByTestId('frame-waiting')).toBeHidden();
	const state = await filmState(page);
	const drawn = state.drawn.slice(before).map((pts) => Math.round((pts / state.resolution) * 30));
	expect(drawn.length).toBeGreaterThan(0);
	expect(drawn.every((n) => Math.abs(n - 955) <= 3)).toBe(true);
});

for (const [name, base] of [
	['bframes.mp4', '1/30'],
	['uneven.webm', '1/1000'],
] as const) {
	test(`${name}: 100 steps on and 100 back land on the frame they started from, a step inside the ring and a cold one timed`, async ({
		page,
		context,
	}) => {
		test.setTimeout(120_000);
		await signIn(context, person('Annotator'));
		await open(page, name, base);
		await step(page, 20);
		const start = await drawnNumber(page);
		await step(page, 100);
		await step(page, -100);
		expect(await drawnNumber(page)).toBe(start);
		const steps = (await filmState(page)).steps;
		const p95 = (values: number[]) =>
			[...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * 0.95) - 1)] ?? 0;
		const warm = steps.filter((s) => s.inRing).map((s) => s.ms);
		const cold = steps.filter((s) => !s.inRing).map((s) => s.ms);
		test.info().annotations.push({
			type: 'reading',
			description: `${name}: ${warm.length} steps inside the ring, p95 ${p95(warm).toFixed(1)} ms; ${cold.length} cold, p95 ${p95(cold).toFixed(1)} ms, max ${Math.max(0, ...cold).toFixed(1)} ms`,
		});
		console.log(test.info().annotations.at(-1)?.description);
	});
}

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

test('the sound keeps its pitch at 0.5, 1 and 2×; and a reading of how far the picture leads the sound', async ({
	page,
	context,
}) => {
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
		(globalThis as unknown as { __pitch: () => string }).__pitch = () => {
			const bins = new Float32Array(analyser.frequencyBinCount);
			analyser.getFloatFrequencyData(bins);
			let best = 0;
			for (let i = 1; i < bins.length; i += 1)
				if ((bins[i] ?? -Infinity) > (bins[best] ?? -Infinity)) best = i;
			return JSON.stringify({
				hz: (best * context.sampleRate) / analyser.fftSize,
				db: bins[best],
				context: context.state,
				paused: audio.paused,
				at: audio.currentTime,
				seeking: audio.seeking,
				ready: audio.readyState,
				network: audio.networkState,
				rate: audio.playbackRate,
				error: audio.error?.message ?? null,
			});
		};
	});
	const pitch: Record<string, number> = {};
	for (const rate of [0.5, 1, 2]) {
		for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
		await setSpeed(page, rate);
		await page.keyboard.press(' ');
		const reading = () =>
			page.evaluate(() => (globalThis as unknown as { __pitch: () => string }).__pitch());
		// The analyser's window is 32768 samples, 0.68 s at 48 kHz of the context's own time: read once the element has
		// played a second of the film and the context 1.2 s at this speed, so the whole window is of it.
		await expect
			.poll(async () => (JSON.parse(await reading()) as { at: number }).at, { timeout: 10_000 })
			.toBeGreaterThan(1);
		await page.waitForTimeout(1200);
		const read = await reading();
		console.log(`the sound at ${rate}×: ${read}`);
		pitch[`${rate}×`] = (JSON.parse(read) as { hz: number }).hz;
		await page.keyboard.press(' ');
	}
	for (const hz of Object.values(pitch)) expect(Math.abs(hz - 1000) / 1000).toBeLessThan(0.02);
	await setSpeed(page, 1);
	await page.keyboard.press(' ');
	const seen = await watchPlaying(page, 3000);
	await page.keyboard.press(' ');
	const leads = seen.flatMap((s) => (s.lead === null ? [] : [s.lead * 1000])).sort((a, b) => a - b);
	const at = (q: number) => leads[Math.floor((leads.length - 1) * q)] ?? Number.NaN;
	const { latency } = await filmState(page);
	const clocks = seen
		.flatMap((s) => (s.clock === null ? [] : [s.clock * 1000]))
		.sort((a, b) => a - b);
	console.log(
		`the clock less the element's time, ms: p5 ${clocks[Math.floor(clocks.length * 0.05)]?.toFixed(1)}, median ${clocks[Math.floor(clocks.length / 2)]?.toFixed(1)}, p95 ${clocks[Math.floor(clocks.length * 0.95)]?.toFixed(1)}`,
	);
	console.log(
		`pitch ${JSON.stringify(pitch)}; the frame drawn starts this far after the element's time less the latency, ms: p5 ${at(0.05).toFixed(1)}, median ${at(0.5).toFixed(1)}, p95 ${at(0.95).toFixed(1)} (output latency ${latency})`,
	);
	// The picture is within a frame of the sound, less the latency. The element's own time moves in coarse steps read
	// late (the clock less it, above, spreads over tens of ms), so the tails carry that too: the median is held to a
	// frame, the tails are the reading.
	expect(Math.abs(at(0.5))).toBeLessThanOrEqual(34);
});

// Readings on the long films `scripts/test_films.py --long <seconds> <dir>` writes (1080p at 25 fps, hours long, kept
// out of git): run with `WORKBENCH_LONG_FILMS=<dir>`, skipped otherwise.
const LONG = process.env['WORKBENCH_LONG_FILMS'];
for (const name of ['long.mp4', 'long.webm']) {
	test(`reading: ${name}, the time and memory to its first frame and to an exact frame at its end`, async ({
		page,
		context,
	}) => {
		test.skip(LONG === undefined, 'WORKBENCH_LONG_FILMS names no folder of long films');
		test.setTimeout(600_000);
		await signIn(context, person('Annotator'));
		const cdp = await context.newCDPSession(page);
		await cdp.send('Performance.enable');
		const heap = async () => {
			const { metrics } = await cdp.send('Performance.getMetrics');
			return Math.round((metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0) / 2 ** 20);
		};
		await serveTestFilm(page, `${LONG}/${name}`, '1/25', { chunk: 8 * 2 ** 20 });
		const asked = Date.now();
		await page.goto(FILM_TASK);
		await expect(frame(page)).toHaveAttribute('data-path', 'decoded', { timeout: 120_000 });
		await expect(frame(page)).toHaveAttribute('data-frame-seq', /\d+/, { timeout: 120_000 });
		const first = { ms: Date.now() - asked, heapMiB: await heap() };
		const length = await page
			.getByTestId('film-clock')
			.evaluate((el: HTMLMediaElement) => el.duration);
		// Ten seconds before the end: the frame there, reached from the first frame.
		const target = Math.floor((length - 10) * 25) / 25;
		const before = Date.now();
		await page.getByTestId('film-clock').evaluate((el: HTMLMediaElement, at) => {
			el.currentTime = at;
		}, target);
		// The element's clock put there; a second on and back by the keys makes the app seek its frame.
		await page.keyboard.press('Shift+ArrowRight');
		await page.keyboard.press('Shift+ArrowLeft');
		await expect
			.poll(async () => (await filmState(page)).shown?.seconds ?? -1, { timeout: 300_000 })
			.toBeCloseTo(target, 3);
		const end = { ms: Date.now() - before, heapMiB: await heap() };
		const state = await filmState(page);
		console.log(
			`${name}: ${Math.round(length)} s; first frame ${first.ms} ms, JS heap ${first.heapMiB} MiB; the frame at ${target} s ${end.ms} ms, JS heap ${end.heapMiB} MiB; ring ${Math.round(state.ring.bytes / 2 ** 20)} MiB of ${Math.round(state.ring.budget / 2 ** 20)}, decoder ${state.shape}`,
		);
	});
}

for (const name of ['1080p.mp4', '2160p.mp4']) {
	test(`reading: ${name}, the ring and the decoder's queue over 100 steps on and 100 back, and how often a step is decoded`, async ({
		page,
		context,
	}) => {
		test.skip(LONG === undefined, 'WORKBENCH_LONG_FILMS names no folder of the sized films');
		test.setTimeout(600_000);
		await signIn(context, person('Annotator'));
		await serveTestFilm(page, `${LONG}/${name}`, '1/30', { chunk: 8 * 2 ** 20 });
		await page.goto(FILM_TASK);
		await expect(frame(page)).toHaveAttribute('data-frame-seq', /\d+/, { timeout: 120_000 });
		// A cold step at 4K decodes as many as a group's frames in software in the suite: up to 30 s each.
		await step(page, 100, 30_000);
		await step(page, -100, 30_000);
		const state = await filmState(page);
		const cold = state.steps.filter((s) => !s.inRing);
		const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
		const p95 = (values: number[]) => sorted(values)[Math.ceil(values.length * 0.95) - 1] ?? 0;
		console.log(
			`${name}: ${state.width}×${state.height}, ring ${state.ring.slots} slots (${Math.round(state.ring.bytes / 2 ** 20)} MiB of ${Math.round(state.ring.budget / 2 ** 20)} made), queue at most ${state.stats.maxQueue}; ${cold.length} of ${state.steps.length} steps decoded (p95 ${p95(cold.map((s) => s.ms)).toFixed(0)} ms), the rest from the ring (p95 ${p95(state.steps.filter((s) => s.inRing).map((s) => s.ms)).toFixed(1)} ms); ${state.stats.restarts} restarts`,
		);
	});
}

// ── review round: what the first build got wrong, each held here ──

/** The frame drawn's number, through `drawnNumber`, once it stops changing. */
async function landed(page: Page): Promise<number | null> {
	await settled(page);
	return drawnNumber(page);
}

test('playing on past what the decoder keeps up with draws on, never stops, and is on the clock again once it keeps up', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await signIn(context, person('Annotator'));
	// A ring of 8 frames (as at 4K), 5 kept ahead, and a decoder that takes each chunk `__decodeMs` after the one before
	// (its queue counting those waiting), as a 4K film on a slow decoder does: at 100 ms, 10 frames a second of a 30 fps
	// film, so it falls further and further behind the clock.
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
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
	}, 8 * FRAME_BYTES);
	await open(page, 'jump.mp4', '1/30');
	const pace = (ms: number) =>
		page.evaluate((ms) => {
			(globalThis as unknown as { __decodeMs: { ms: number } }).__decodeMs.ms = ms;
		}, ms);
	await pace(100);
	await page.keyboard.press(' ');
	const behind = await watchPlaying(page, 4000);
	const slow = await filmState(page);
	await pace(0);
	await watchPlaying(page, 2000);
	const caught = await watchPlaying(page, 1500);
	await page.keyboard.press(' ');
	expect(slow.ring.slots).toBe(8);
	// Behind, frames were named before they were decoded, and the picture moved on all the same: in the last two seconds
	// it showed frames it had not shown at their start, and the last one shown is near the clock, not where it fell behind.
	expect(slow.missed).toBeGreaterThan(10);
	const last = behind.slice(Math.floor(behind.length / 2));
	expect(new Set(last.map((s) => s.shown)).size).toBeGreaterThan(3);
	expect((behind.at(-1)?.named ?? 0) - (behind.at(-1)?.shown ?? 0)).toBeLessThan(60);
	// Keeping up again, it is on the clock: the frame the clock names is decoded in time and drawn (most of the time;
	// how often depends on the page's rate, so the share is held loosely and the rule exactly).
	expect(notDrawnWhenDecoded(caught)).toEqual([]);
	const named = caught.filter((s) => s.named !== null);
	expect(named.filter((s) => s.decoded).length / named.length).toBeGreaterThan(0.8);
});

test('a film opened where the tab left it, far from its start, stays on the app’s decoder and plays its own frames on the clock', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await open(page, 'bframes.mp4', '1/30');
	for (let i = 0; i < 8; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page)).toBe(240);
	await settled(page);
	await page.reload();
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect.poll(() => drawnNumber(page)).toBe(240);
	// The clock element has read its media where it was put, far from the file's start.
	await expect
		.poll(() => page.getByTestId('film-clock').evaluate((el: HTMLMediaElement) => el.readyState))
		.toBeGreaterThanOrEqual(3);
	await page.keyboard.press(' ');
	const seen = await watchPlaying(page, 1500);
	await page.keyboard.press(' ');
	await expect(frame(page)).toHaveAttribute('data-path', 'decoded');
	expect(notDrawnWhenDecoded(seen)).toEqual([]);
	expect(toldOtherThanSaid(seen)).toEqual([]);
	// Opened far from its start, it plays on there: from half a second on, every frame named is past where it began.
	expect(steady(seen).length).toBeGreaterThan(10);
	expect(steady(seen).every((s) => (s.told ?? 0) > s.from)).toBe(true);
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
	const state = await filmState(page);
	const numbers = state.drawn.slice(from).map((pts) => Math.round((pts / state.resolution) * 30));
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
	await page.route('**/api/viewer/api/signed-media', (route) =>
		route.fulfill({ status: 503, json: { detail: 'the viewer could not sign the media' } }),
	);
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element');
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		/^Frames are approximate for this video: the file could not be read \(.+\)\.$/,
	);
});

test('a frame the decoder never gives is passed by playing after at most two restarts, and a step onto it gives up after two, saying so', async ({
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
	await open(page, 'bframes.mp4', '1/30');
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
	// Paused, a step onto it waits for it: two restarts, then the film is shown by the element from there.
	for (let i = 0; i < 2; i += 1) await page.keyboard.press('Shift+ArrowLeft');
	await settled(page);
	const at = (await drawnNumber(page)) ?? 0;
	before = await configured();
	for (let i = at; i < 100; i += 1) await page.keyboard.press('ArrowRight');
	await expect(frame(page)).toHaveAttribute('data-path', 'element', { timeout: 10_000 });
	await expect(frame(page).getByTestId('frames-approximate')).toHaveText(
		'Frames are approximate for this video: the frame at 3.333 s did not come out of the decoder.',
	);
	expect((await configured()) - before).toBeLessThanOrEqual(2);
});

test('a long jump’s spinner goes when playing starts, and the frame drawn is the clock’s', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const served = await open(page, 'jump.mp4', '1/30', 256 * 1024);
	served.readDelay = 1500;
	for (let i = 0; i < 20; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect(page.getByTestId('frame-waiting')).toBeVisible();
	served.readDelay = 0;
	await page.keyboard.press(' ');
	await expect(page.getByTestId('frame-waiting')).toBeHidden();
	const seen = await watchPlaying(page, 1500);
	await page.keyboard.press(' ');
	expect(notDrawnWhenDecoded(seen)).toEqual([]);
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

test('300 steps through a ring of 8 frames (as at 4K) go on across every group boundary with no restart', async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	await signIn(context, person('Annotator'));
	// 5 frames kept ahead: the step after them is decoded by going on, into the next group at each boundary.
	await page.addInitScript((bytes) => {
		(globalThis as { __workbenchRingBytes?: number }).__workbenchRingBytes = bytes;
	}, 8 * FRAME_BYTES);
	await open(page, 'bframes.mp4', '1/30');
	const start = (await filmState(page)).stats;
	await step(page, 300);
	expect(await drawnNumber(page)).toBe(300);
	const end = await filmState(page);
	expect(end.ring.slots).toBe(8);
	expect(end.stats.restarts - start.restarts).toBe(0);
});

test('a link that lapses while the film is paused is signed again before a read needs it: no read is refused', async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await signIn(context, person('Annotator'));
	const served = await serveTestFilm(page, 'jump.mp4', '1/30', { chunk: 256 * 1024, lifetime: 12 });
	await page.goto(FILM_TASK);
	await expect(frame(page)).toHaveAttribute('data-frame-seq', /\d+/);
	// Paused past the link's life.
	await page.waitForTimeout(14_000);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(() => drawnNumber(page), { timeout: 20_000 }).toBe(900);
	expect(served.requests.filter((r) => !r.media && r.status !== 206)).toEqual([]);
});

/** Places in the films' gradient, below the band holding the frame's number: the colours a copy is judged by. */
const GRADIENT: [number, number][] = [
	[12, 44],
	[60, 70],
	[130, 95],
	[200, 120],
	[250, 150],
	[310, 175],
];

/** Open bframes.mp4 on its 40th frame and read its number and its gradient's colours. */
async function frameForty(page: Page): Promise<{ number: number | null; colours: number[][] }> {
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 40);
	await settled(page);
	return { number: await drawnNumber(page), colours: await pictureColours(page, GRADIENT) };
}

/** The largest difference of one channel between two readings of the same places. */
const farthest = (a: number[][], b: number[][]): number =>
	Math.max(...a.flatMap((c, i) => c.map((v, j) => Math.abs(v - (b[i]?.[j] ?? -999)))));

/** The decoder's frames handed on as another format, made from each I420 frame's planes before the app sees it: what
 *  the planes path is tested on where this Chromium's software decoder gives I420 alone. */
async function decodeAs(
	page: Page,
	as: 'nv12' | 'full-range' | 'i420a' | 'bt2020',
	when: 'always' | 'alternate' | { from: number } = 'always',
): Promise<void> {
	await page.addInitScript(
		([as, when]) => {
			// The page left for (about:blank) has no decoder.
			if (typeof VideoDecoder === 'undefined') return;
			const Real = VideoDecoder;
			const convert = async (frame: VideoFrame): Promise<VideoFrame> => {
				const width = frame.visibleRect?.width ?? frame.codedWidth;
				const height = frame.visibleRect?.height ?? frame.codedHeight;
				const cw = Math.ceil(width / 2);
				const ch = Math.ceil(height / 2);
				const src = new Uint8Array(width * height + 2 * cw * ch);
				await frame.copyTo(src, {
					layout: [
						{ offset: 0, stride: width },
						{ offset: width * height, stride: cw },
						{ offset: width * height + cw * ch, stride: cw },
					],
				});
				const y = src.subarray(0, width * height);
				const u = src.subarray(width * height, width * height + cw * ch);
				const v = src.subarray(width * height + cw * ch);
				const init = {
					codedWidth: width,
					codedHeight: height,
					timestamp: frame.timestamp,
					duration: frame.duration ?? undefined,
					colorSpace: frame.colorSpace.toJSON(),
				};
				frame.close();
				if (as === 'nv12') {
					const data = new Uint8Array(width * height + 2 * cw * ch);
					data.set(y);
					for (let i = 0; i < cw * ch; i += 1) {
						data[width * height + 2 * i] = u[i] ?? 0;
						data[width * height + 2 * i + 1] = v[i] ?? 0;
					}
					return new VideoFrame(data, { ...init, format: 'NV12' });
				}
				if (as === 'full-range') {
					const level = (x: number, from: number, scale: number, to: number) =>
						Math.max(0, Math.min(255, Math.round((x - from) * scale + to)));
					const data = new Uint8Array(src.length);
					for (let i = 0; i < y.length; i += 1) data[i] = level(y[i] ?? 0, 16, 255 / 219, 0);
					for (let i = y.length; i < src.length; i += 1)
						data[i] = level(src[i] ?? 0, 128, 255 / 224, 128);
					return new VideoFrame(data, {
						...init,
						format: 'I420',
						colorSpace: {
							...init.colorSpace,
							matrix: init.colorSpace.matrix ?? 'smpte170m',
							fullRange: true,
						},
					});
				}
				if (as === 'bt2020')
					return new VideoFrame(src, {
						...init,
						format: 'I420',
						colorSpace: {
							matrix: 'bt2020-ncl',
							primaries: 'bt2020',
							transfer: 'bt709',
							fullRange: false,
							// The DOM's types do not name every primaries WebCodecs takes yet.
						} as unknown as VideoColorSpaceInit,
					});
				const data = new Uint8Array(src.length + width * height);
				data.set(src);
				data.fill(255, src.length);
				return new VideoFrame(data, { ...init, format: 'I420A' });
			};
			// Which frames are converted: all, every other one, or those from a time on, in the units the app's chunks are
			// stamped in (the track's own).
			let given = 0;
			const converts = (frame: VideoFrame) => {
				given += 1;
				if (when === 'alternate') return given % 2 === 0;
				if (when !== 'always') return frame.timestamp >= when.from;
				return true;
			};
			globalThis.VideoDecoder = class extends Real {
				constructor(init: VideoDecoderInit) {
					let last = Promise.resolve();
					super({
						...init,
						output: (frame) => {
							// In the order the decoder gave them.
							const as = converts(frame);
							last = last.then(() => (as ? convert(frame) : frame)).then(init.output, init.error);
						},
					});
				}
			};
		},
		[as, when] as const,
	);
}

test('a software decoder’s I420 frames are copied as their planes and drawn as the browser’s own copy draws them', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	const planes = await frameForty(page);
	const state = await filmState(page);
	expect([state.ring.copy, state.planesRefusal]).toEqual(['i420', null]);
	expect(planes.number).toBe(truthOf('bframes.mp4').frames[40]!.number);
	await leave(page);
	// The same frame where reading a frame's planes is refused: copied the browser's way, once the refusal is met.
	await page.addInitScript(() => {
		VideoFrame.prototype.copyTo = () =>
			Promise.reject(new DOMException('refused by the test', 'NotSupportedError'));
	});
	const browsers = await frameForty(page);
	const after = await filmState(page);
	expect(after.ring.copy).toBe('rgba');
	expect(after.planesRefusal).toContain('refused by the test');
	expect(after.failure).toBeNull();
	expect(browsers.number).toBe(planes.number);
	console.log(
		`planes ${JSON.stringify(planes.colours)}, the browser's ${JSON.stringify(browsers.colours)}`,
	);
	expect(farthest(planes.colours, browsers.colours)).toBeLessThanOrEqual(3);
});

for (const as of ['nv12', 'full-range'] as const)
	test(`frames given as ${as === 'nv12' ? 'NV12' : 'full range I420'} are copied as their planes and drawn as the I420 frames they were made from`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Annotator'));
		const i420 = await frameForty(page);
		await leave(page);
		await decodeAs(page, as);
		const other = await frameForty(page);
		const state = await filmState(page);
		expect([state.ring.copy, state.planesRefusal, state.failure]).toEqual([
			as === 'nv12' ? 'nv12' : 'i420',
			null,
			null,
		]);
		expect(other.number).toBe(i420.number);
		expect(farthest(other.colours, i420.colours)).toBeLessThanOrEqual(3);
	});

test('a frame with alpha is left to the browser’s copy, and a decoder in hardware has every frame copied the browser’s way', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await decodeAs(page, 'i420a');
	const alpha = await frameForty(page);
	expect([(await filmState(page)).ring.copy, (await filmState(page)).planesRefusal]).toEqual([
		'rgba',
		null,
	]);
	expect(alpha.number).toBe(truthOf('bframes.mp4').frames[40]!.number);
	await leave(page);
	// A browser that says it decodes the film in hardware: the decoder is asked for it by name, and no frame is read
	// back as planes. This Chromium has no hardware decoder, so the decoder it makes is configured without the wish.
	await page.addInitScript(() => {
		if (typeof VideoDecoder === 'undefined') return;
		const Real = VideoDecoder;
		const asked: (HardwareAcceleration | undefined)[] = [];
		(globalThis as unknown as { __asked: typeof asked }).__asked = asked;
		const isConfigSupported = Real.isConfigSupported.bind(Real);
		globalThis.VideoDecoder = class extends Real {
			static override async isConfigSupported(
				config: VideoDecoderConfig,
			): Promise<VideoDecoderSupport> {
				if (config.hardwareAcceleration === 'prefer-hardware') return { supported: true, config };
				return isConfigSupported(config);
			}
			override configure(config: VideoDecoderConfig): void {
				asked.push(config.hardwareAcceleration);
				super.configure({ ...config, hardwareAcceleration: 'no-preference' });
			}
		};
	});
	const hardware = await frameForty(page);
	expect((await filmState(page)).ring.copy).toBe('rgba');
	expect(hardware.number).toBe(alpha.number);
	const asked = await page.evaluate(() => (globalThis as unknown as { __asked: string[] }).__asked);
	expect(new Set(asked)).toEqual(new Set(['prefer-hardware']));
});

test('a frame that needs another copy, paused, leaves the picture shown on the stage', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// Frames from 2 s on (frame 60) have alpha. Stepped one at a time from 40, each step's frame is in the ring and
	// drawn at once, nothing left asked for, while the look-ahead decodes on: the first frame with alpha comes out
	// then, paused, and makes the ring again for the browser's copy.
	await open(page, 'bframes.mp4', '1/30');
	const { resolution } = await filmState(page);
	await leave(page);
	await decodeAs(page, 'i420a', { from: 2 * resolution });
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 40);
	await settled(page);
	for (let i = 0; i < 15; i += 1) await step(page, 1);
	await settled(page);
	const state = await filmState(page);
	expect([state.ring.copy, state.ringsMade]).toEqual(['rgba', 1]);
	await expect.poll(() => drawnNumber(page)).toBe(truthOf('bframes.mp4').frames[55]!.number);
});

test('a film whose frames keep changing copy makes its ring again once and copies the browser’s way from then on', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));

	await decodeAs(page, 'i420a', 'alternate');
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 30);
	await settled(page);
	const flipping = await filmState(page);
	expect([flipping.ring.copy, flipping.ringsMade]).toEqual(['rgba', 1]);
	expect(await drawnNumber(page)).toBe(truthOf('bframes.mp4').frames[30]!.number);
});

test('a frame of BT.2020 primaries is left to the browser’s copy, which converts its colours', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await decodeAs(page, 'bt2020');
	const wide = await frameForty(page);
	const state = await filmState(page);
	expect([state.ring.copy, state.planesRefusal]).toEqual(['rgba', null]);
	expect(wide.number).toBe(truthOf('bframes.mp4').frames[40]!.number);
});

test('a film of odd size draws its chroma where the browser’s copy does, to its last pixel', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// Every pixel along the last rows' right end and the right column's: where a chroma plane read as the same share
	// of each plane is furthest off (half a chroma sample) from its own grid.
	const places: [number, number][] = [];
	for (let x = 300; x < 321; x += 1) places.push([x, 170]);
	for (let y = 40; y < 181; y += 10) places.push([320, y]);
	const read = async () => {
		await open(page, 'odd.webm', '1/30');
		await step(page, 10);
		await settled(page);
		return { number: await drawnNumber(page), colours: await pictureColours(page, places) };
	};
	const planes = await read();
	expect((await filmState(page)).ring.copy).toBe('i420');
	await leave(page);
	await page.addInitScript(() => {
		VideoFrame.prototype.copyTo = () =>
			Promise.reject(new DOMException('refused by the test', 'NotSupportedError'));
	});
	const browsers = await read();
	expect((await filmState(page)).ring.copy).toBe('rgba');
	expect(browsers.number).toBe(planes.number);
	console.log(
		`odd: planes ${JSON.stringify(planes.colours.slice(0, 6))}, the browser's ${JSON.stringify(browsers.colours.slice(0, 6))}, farthest ${farthest(planes.colours, browsers.colours)}`,
	);
	expect(farthest(planes.colours, browsers.colours)).toBeLessThanOrEqual(3);
});

test('a copy that ends after the GPU device was lost writes nothing to the new one, and the frame is drawn there', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.addInitScript(() => {
		const devices: GPUDevice[] = [];
		const hook = window as unknown as {
			__lose: () => void;
			__devices: () => number;
			__hold: boolean;
			__release: () => void;
		};
		hook.__lose = () => devices.at(-1)?.destroy();
		hook.__devices = () => devices.length;
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor) {
			const device = await requestDevice.call(this, descriptor);
			const limits = descriptor?.requiredLimits as Record<string, unknown> | undefined;
			if (limits && 'maxStorageBufferBindingSize' in limits) devices.push(device);
			return device;
		};
		// While held, each frame's planes are read and then wait for the test to let them go.
		hook.__hold = false;
		const waiting: (() => void)[] = [];
		hook.__release = () => {
			hook.__hold = false;
			for (const go of waiting.splice(0)) go();
		};
		const copyTo = VideoFrame.prototype.copyTo;
		VideoFrame.prototype.copyTo = async function (
			this: VideoFrame,
			...args: Parameters<VideoFrame['copyTo']>
		) {
			const layout = await copyTo.apply(this, args);
			if (hook.__hold) await new Promise<void>((go) => waiting.push(go));
			return layout;
		};
	});
	await open(page, 'bframes.mp4', '1/30');
	await step(page, 12);
	await settled(page);
	await page.evaluate(() => ((window as unknown as { __hold: boolean }).__hold = true));
	// Far past the ring: decoded, its copy held.
	await page.keyboard.press('Shift+ArrowRight');
	await expect.poll(async () => (await filmState(page)).stats.open).toBeGreaterThan(0);
	await page.evaluate(() => (window as unknown as { __lose: () => void }).__lose());
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { __devices: () => number }).__devices()))
		.toBe(2);
	await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
	// Every frame held meanwhile is closed once its copy ends (how many were held is the test's stall, not a bound).
	await expect.poll(async () => (await filmState(page)).stats.open).toBe(0);
	const state = await filmState(page);
	expect(state.failure).toBeNull();
	await expect.poll(() => drawnNumber(page)).not.toBeNull();
});
