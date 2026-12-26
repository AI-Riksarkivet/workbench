import { openSync, readFileSync, readSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { serveLabels } from './labels';
import type { Row } from './mock-projects';

/**
 * The test films (`scripts/test_films.py`, written into `e2e/films/`): each frame carries its number in its pixels, 12
 * cells of 16 px, 4 px apart, 8 px from the picture's top left, white for a 1 (the most significant first), and each
 * film's `<name>.json` is what FFmpeg presents of it: each frame's number and time in seconds, the edit list applied.
 */
const DIR = new URL('./films/', import.meta.url);
const BITS = 12;
const CELL = 16;
const GAP = 4;
const TOP = 8;
const LEFT = 8;

export interface Truth {
	note: string;
	frames: { number: number; time: number }[];
}

export const truthOf = (name: string): Truth =>
	JSON.parse(readFileSync(new URL(`${name}.json`, DIR), 'utf8')) as Truth;

/**
 * The films task's film is `name`, its labels `rows` (none), under the time base `base` (the annotator names the item's
 * base with its rows): every signed link the page asks for in byte ranges serves the film, as the viewer serves a cell. What
 * is returned lists the byte-range requests answered, each with its status, its first byte (`from`) and the bytes it
 * served, makes every link seen so far stop serving (`expire`, as a link past its lifetime is refused 403), and
 * delays each answer by `delay` ms from then on. With `chunk`, an answer carries at most that many bytes of the range
 * asked, as a server may answer a shorter range than asked, and the app reads on with another request where the answer
 * ended. With `holdClock`, the clock element's reads (the page's media requests) wait until `releaseClock`, as an
 * element that has not read its media yet. `readDelay` delays the app's own reads alone (the demuxer's, not the clock
 * element's), as a slow store does. With `lifetime`, a link serves for that many seconds from its first request and is
 * refused after (403), and the viewer's signing door says so (`expires_at`), as the viewer's links lapse.
 */
export async function serveTestFilm(
	page: Page,
	name: string,
	base: string,
	{
		chunk,
		holdClock = false,
		lifetime,
		rows = [],
	}: { chunk?: number; holdClock?: boolean; lifetime?: number; rows?: Row[] } = {},
) {
	let releaseClock = (): void => {};
	const clockHeld = holdClock
		? new Promise<void>((done) => (releaseClock = done))
		: Promise.resolve();
	// A name in `e2e/films/`, or a path elsewhere (the long films of the readings, read a range at a time).
	const path = name.startsWith('/') ? name : fileURLToPath(new URL(name, DIR));
	const length = statSync(path).size;
	const file = openSync(path, 'r');
	const bytes = (from: number, to: number): Buffer => {
		const out = Buffer.alloc(to + 1 - from);
		readSync(file, out, 0, out.length, from);
		return out;
	};
	const type = name.endsWith('.webm') ? 'video/webm' : 'video/mp4';
	const expired = new Set<string>();
	const links = new Set<string>();
	/** When each link was first asked for (ms). */
	const firstSeen = new Map<string, number>();
	const served = {
		requests: [] as { status: number; link: string; bytes: number; media: boolean; from: number }[],
		delay: 0,
		readDelay: 0,
		/** The most bytes an answer to the app's own reads carries, changed by a test as it goes (`chunk` at first). */
		chunk,
		expire: () => {
			for (const link of links) expired.add(link);
		},
		/** Whether `link` (a signed URL's path) would be served now: one never asked for yet serves. */
		serves: (link: string): boolean =>
			!expired.has(link) &&
			!(
				lifetime !== undefined && Date.now() - (firstSeen.get(link) ?? Date.now()) > lifetime * 1000
			),
		releaseClock: () => releaseClock(),
	};
	await page.route('**/api/viewer/api/signed-media/*', async (route) => {
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		if (!range) return route.fallback();
		const link = new URL(route.request().url()).pathname;
		links.add(link);
		const media = route.request().resourceType() === 'media';
		if (media) await clockHeld;
		if (served.delay > 0) await new Promise((done) => setTimeout(done, served.delay));
		if (!media && served.readDelay > 0)
			await new Promise((done) => setTimeout(done, served.readDelay));
		if (!firstSeen.has(link)) firstSeen.set(link, Date.now());
		const lapsed =
			lifetime !== undefined && Date.now() - (firstSeen.get(link) ?? 0) > lifetime * 1000;
		const from = Number(range[1]);
		if (expired.has(link) || lapsed) {
			served.requests.push({ status: 403, link, bytes: 0, media, from });
			return route.fulfill({ status: 403, json: { detail: 'the media URL expired' } });
		}
		const asked = range[2] ? Math.min(Number(range[2]), length - 1) : length - 1;
		const most = media ? chunk : served.chunk;
		const to = most === undefined ? asked : Math.min(asked, from + most - 1);
		served.requests.push({ status: 206, link, bytes: to + 1 - from, media, from });
		return route.fulfill({
			status: 206,
			body: bytes(from, to),
			contentType: type,
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${length}` },
		});
	});
	if (lifetime !== undefined)
		await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, async (route) => {
			const answer = await route.fetch();
			const signed = (await answer.json()) as { urls: Record<string, unknown>[] };
			const at = Date.parse(answer.headers()['date'] ?? '') / 1000;
			await route.fulfill({
				response: answer,
				json: { urls: signed.urls.map((u) => ({ ...u, expires_at: at + lifetime })) },
			});
		});
	await serveLabels(page, rows, base);
	return served;
}

/** The stage's view: one picture pixel a CSS pixel, the picture's origin `at` CSS pixels into the canvas, clear of the
 *  stage's overlays at its top left. */
export const AT = { x: 64, y: 72 };

/** The bytes a 320 × 180 test film's frame holds in the ring, copied as RGBA (`slotBytes`): what a test sizes a ring of
 *  so many frames by. */
export const FRAME_BYTES = 320 * 180 * 4;

/** The frame number drawn on the stage now, read from its pixels; null when the cells read as no number (a frame not
 *  drawn, or the stage cleared). */
export async function drawnNumber(page: Page): Promise<number | null> {
	await page.evaluate(
		(at) =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView({ zoom: 1, panX: at.x, panY: at.y }),
		AT,
	);
	const canvas = page.getByTestId('video-frame').getByTestId('image-stage-picture');
	const png = await canvas.screenshot();
	return page.evaluate(
		async ([bytes, at, layout]) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const scratch = new OffscreenCanvas(bitmap.width, bitmap.height);
			const context = scratch.getContext('2d', { willReadFrequently: true });
			if (!context) return null;
			context.drawImage(bitmap, 0, 0);
			const scale = bitmap.width / (layout.cssWidth || bitmap.width);
			let value = 0;
			for (let bit = 0; bit < layout.bits; bit += 1) {
				const x = (at.x + layout.left + bit * (layout.cell + layout.gap) + layout.cell / 2) * scale;
				const y = (at.y + layout.top + layout.cell / 2) * scale;
				const [r = 0, g = 0, b = 0] = context.getImageData(Math.round(x), Math.round(y), 1, 1).data;
				const level = (r + g + b) / 3;
				// White is a 1, black a 0; the grey of the band between is no number at all.
				if (level > 200) value = value * 2 + 1;
				else if (level < 56) value *= 2;
				else return null;
			}
			return value;
		},
		[
			[...png],
			AT,
			{
				bits: BITS,
				cell: CELL,
				gap: GAP,
				top: TOP,
				left: LEFT,
				cssWidth: (await canvas.boundingBox())?.width ?? 0,
			},
		] as const,
	);
}

/** What the suite's hooks say of the film open now (`packages/timeline/src/film/test-hooks.ts`). */
export interface FilmState {
	resolution: number;
	width: number;
	height: number;
	sound: boolean;
	soundStart: number | null;
	notes: string[];
	shown: { seq: number; pts: number; duration: number; seconds: number } | null;
	stats: {
		restarts: number;
		flushes: number;
		maxQueue: number;
		fed: number;
		outputs: number;
		made: number;
	};
	/** How many frames the decoder gave out again after giving them once since the film opened. */
	decodedAgain: number;
	queued: number;
	error: string | null;
	/** The first frame's sizes and format, as the decoder gave it. */
	shape: string | null;
	ring: {
		slots: number;
		made: number;
		held: number;
		bytes: number;
		budget: number;
	};
	/** The bytes of frames the decoder may be fed in one animation frame (`FEED_BYTES_PER_FRAME`). */
	feedBound: number;
	/** The most bytes of frames fed in one animation frame, and for each of the last animation frames the decoder was fed
	 *  in, the bytes fed and the frames it gave out. */
	maxFedBytesPerFrame: number;
	fedBytesPerFrame: number[];
	outputsPerFrame: number[];
	/** The pts of the frame being reached, else of the one shown. */
	current: number | null;
	steps: { ms: number; inRing: boolean }[];
	skipped: number;
	missed: number;
	drawnPlaying: number;
	drawn: number[];
	named: { seconds: number; seq: number; pts: number; drawn: boolean } | null;
	/** The moment the frame drawn last while playing is at (`FilmPlayer.moment`). */
	clockSaid: number | null;
	/** How many times playing has started. */
	plays: number;
	waiting: boolean;
	latency: number;
	failure: string | null;
}

export async function filmState(page: Page): Promise<FilmState> {
	const all = await page.evaluate(() =>
		(globalThis as unknown as { __workbenchFilms: () => unknown[] }).__workbenchFilms(),
	);
	const [one] = all as FilmState[];
	if (!one || all.length !== 1) throw new Error(`${all.length} films are open, not one`);
	return one;
}

/** The decode place (`seq`) of the frame the app's decoder draws now, or null while it draws none (or no film is open). */
export async function shownSeq(page: Page): Promise<number | null> {
	return page.evaluate(() => {
		const films = (
			globalThis as unknown as { __workbenchFilms?: () => { shown: { seq: number } | null }[] }
		).__workbenchFilms;
		return films?.()[0]?.shown?.seq ?? null;
	});
}

/** Wait until the app's decoder has drawn a frame. The stage first: a page just gone to signs in by a redirect of its own,
 *  and one asked something while it is on its way out ends the ask with its context; a locator waits across it, and the
 *  stage is drawn only once the person is signed in. */
export async function frameDrawn(page: Page, timeout?: number): Promise<void> {
	await expect(filmFrame(page)).toBeVisible({ timeout });
	await expect.poll(() => shownSeq(page), { timeout }).not.toBeNull();
}

/** The task the films' tests open: the demo's video, whose film is served from `e2e/films/` instead. */
export const FILM_TASK = '/projects/films/tasks/films-t1';

/** The stage the films task draws its film on. */
export const filmFrame = (page: Page) => page.getByTestId('video-frame');

/** Open the films task on `name`, under `base`, and wait for its first frame drawn by the app's own decoder. */
export async function openFilm(
	page: Page,
	name: string,
	base: string,
	chunk?: number,
	rows?: Row[],
) {
	const served = await serveTestFilm(page, name, base, { chunk, rows });
	await page.goto(FILM_TASK);
	await expect(filmFrame(page)).toHaveAttribute('data-path', 'decoded');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await frameDrawn(page).catch(async (error: unknown) => {
		throw new Error(`no frame drawn: ${JSON.stringify(await filmState(page))}`, { cause: error });
	});
	return served;
}

/** Leave the task with its kept playhead forgotten, so the next film opens on its first frame. */
export async function leaveFilm(page: Page): Promise<void> {
	await page.evaluate(() => sessionStorage.clear());
	await page.goto('about:blank');
}

/** The decoder's state once it has stopped: nothing queued and no frame out for 300 ms. A step's look-ahead goes on
 *  after its frame is drawn; what a later step decodes is counted from here. */
export async function settled(page: Page): Promise<FilmState> {
	let last = await filmState(page);
	for (;;) {
		// oxlint-disable-next-line no-restricted-properties -- settled is quiet for 300 ms: a decoder's reorder buffer gives no signal that it has given its last frame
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
export async function step(page: Page, n: number, timeout?: number): Promise<void> {
	const key = n < 0 ? 'ArrowLeft' : 'ArrowRight';
	for (let i = 0; i < Math.abs(n); i += 1) {
		const before = await shownSeq(page);
		await page.keyboard.press(key);
		try {
			await expect.poll(() => shownSeq(page), { timeout }).not.toBe(before);
		} catch (error) {
			const { ring, stats, error: failure, queued, shape, current, shown } = await filmState(page);
			throw new Error(
				`step ${i + 1} of ${n} did not move from seq ${before}: ${JSON.stringify({ ring, stats, failure, queued, shape, current, shown })}`,
				{ cause: error },
			);
		}
	}
}

/** The transport's speed set to `rate` from its button, which steps through the speeds it offers. */
export async function setSpeed(page: Page, rate: number): Promise<void> {
	const button = page.getByRole('button', { name: /^Playback speed / });
	for (let i = 0; i < 6; i += 1) {
		if ((await button.getAttribute('aria-label'))?.startsWith(`Playback speed ${rate}×`)) return;
		await button.click();
	}
	throw new Error(`the transport offers no speed ${rate}×`);
}

/** What the page saw on every animation frame for `ms` of playing: the frame the clock named, the frame drawn and its
 *  start and length in seconds, the element's own time and the sound's latency. */
export async function watchPlaying(page: Page, ms: number) {
	return page.evaluate(async (ms) => {
		const films = (globalThis as unknown as { __workbenchFilms: () => Record<string, unknown>[] })
			.__workbenchFilms;
		const audio = document.querySelector<HTMLAudioElement>('[data-testid="film-clock"]');
		if (!audio) throw new Error('no film clock');
		const seen: {
			named: number | null;
			decoded: boolean;
			wall: number;
			told: number | null;
			said: number | null;
			plays: number;
			shown: number | null;
			start: number | null;
			length: number | null;
			element: number;
			ended: boolean;
			from: number;
			rate: number;
			latency: number;
			lead: number | null;
			clock: number | null;
		}[] = [];
		// Where playing began: the element's time when the watch starts, a moment after the press.
		const from = audio.currentTime;
		// The film played to its end within the watch: the page then puts the element back on the last frame, where it no
		// longer says so itself.
		let over = false;
		const end = () => (over = true);
		audio.addEventListener('ended', end);
		const begun = performance.now();
		const until = begun + ms;
		await new Promise<void>((done) => {
			const each = () => {
				const film = films()[0] as {
					latency: number;
					resolution: number;
					named: { seq: number; seconds: number; drawn: boolean } | null;
					clockSaid: number | null;
					plays: number;
					shown: { seq: number; seconds: number; duration: number } | null;
				};
				seen.push({
					named: film.named?.seq ?? null,
					decoded: film.named?.drawn ?? false,
					told: film.named?.seconds ?? null,
					said: film.clockSaid,
					plays: film.plays,
					wall: performance.now() - begun,
					shown: film.shown?.seq ?? null,
					start: film.shown?.seconds ?? null,
					length: film.shown ? film.shown.duration / film.resolution : null,
					element: audio.currentTime,
					ended: over || audio.ended,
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
		audio.removeEventListener('ended', end);
		return seen;
	}, ms);
}

export type Seen = Awaited<ReturnType<typeof watchPlaying>>;

/** The animation frames from half a second after the press on: the clock has met the element by then. */
export const steady = (seen: Seen): Seen => seen.filter((s) => s.wall >= 500);

/** The animation frames from the first the clock spoke for in this play: before it (an animation frame can come between
 *  the press and the page's effect that starts playing, and its first tick) what the page says is the last play's, and
 *  the clock, stopped, says no moment. From then on it says one at every frame, until the film ends, which stops it. */
function ticked(seen: Seen): Seen {
	const play = Math.max(...seen.map((s) => s.plays));
	const first = seen.findIndex((s) => s.plays === play && s.told !== null && s.said !== null);
	return first === -1 ? [] : seen.slice(first).filter((s) => !s.ended);
}

/** The animation frames at which the frame the clock named was decoded by then and the frame drawn is not it, or starts
 *  after the moment the clock said (by more than a millisecond, the rounding of a moment to the track's units): none
 *  may be, however often the page draws. A frame's end is not judged: the WebM test film's frames are each given one
 *  unit. */
export const drawnOffTheClock = (seen: Seen): Seen =>
	ticked(seen).filter(
		(s) =>
			s.named !== null &&
			s.decoded &&
			(s.named !== s.shown || s.start === null || (s.told ?? Number.NaN) < s.start - 0.001),
	);

/** The animation frames at which the moment named is not the one the clock said: none, nothing added to it. */
export const toldOtherThanSaid = (seen: Seen): Seen =>
	ticked(seen).filter((s) => s.told !== s.said);

/** The number FFmpeg presents at `seconds` of `truth`: the last frame starting at or before it. */
export function numberAt(
	truth: { number: number; time: number }[],
	seconds: number,
): number | null {
	let found: number | null = null;
	for (const f of truth) {
		if (f.time <= seconds + 1e-6) found = f.number;
		else break;
	}
	return found;
}
