import { openSync, readFileSync, readSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { ipc } from './mock-annotations';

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
 * The films task's film is `name`, its labels none, under the time base `base` (the annotator names the item's base
 * with its rows): every signed link the page asks for in byte ranges serves the film, as the viewer serves a cell. What
 * is returned counts the byte-range requests answered and their status, makes every link seen so far stop serving
 * (`expire`, as a link past its lifetime is refused 403), and delays each answer by `delay` ms from then on. With
 * `chunk`, an answer carries at most that many bytes of the range asked, as a server may answer a shorter range than
 * asked: the demuxer asks for the rest of the file each time and reads what it needs, so this is what makes a jump far
 * into a small film need a new request. With `holdClock`, the clock element's reads (the page's media requests) wait
 * until `releaseClock`, as an element that has not read its media yet. `readDelay` delays the app's own reads alone
 * (the demuxer's, not the clock element's), as a slow store does. With `lifetime`, a link serves for that many seconds
 * from its first request and is refused after (403), and the viewer's signing door says so (`expires_at`), as the
 * viewer's links lapse.
 */
export async function serveTestFilm(
	page: Page,
	name: string,
	base: string,
	{
		chunk,
		holdClock = false,
		lifetime,
	}: { chunk?: number; holdClock?: boolean; lifetime?: number } = {},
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
		requests: [] as { status: number; link: string; bytes: number; media: boolean }[],
		delay: 0,
		readDelay: 0,
		/** The most bytes an answer to the app's own reads carries, changed by a test as it goes (`chunk` at first). */
		chunk,
		expire: () => {
			for (const link of links) expired.add(link);
		},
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
		if (expired.has(link) || lapsed) {
			served.requests.push({ status: 403, link, bytes: 0, media });
			return route.fulfill({ status: 403, json: { detail: 'the media URL expired' } });
		}
		const from = Number(range[1]);
		const asked = range[2] ? Math.min(Number(range[2]), length - 1) : length - 1;
		const most = media ? chunk : served.chunk;
		const to = most === undefined ? asked : Math.min(asked, from + most - 1);
		served.requests.push({ status: 206, link, bytes: to + 1 - from, media });
		return route.fulfill({
			status: 206,
			body: bytes(from, to),
			contentType: type,
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${length}` },
		});
	});
	if (lifetime !== undefined)
		await page.route('**/api/viewer/api/signed-media', async (route) => {
			const answer = await route.fetch();
			const signed = (await answer.json()) as { urls: Record<string, unknown>[] };
			const at = Date.parse(answer.headers()['date'] ?? '') / 1000;
			await route.fulfill({
				response: answer,
				json: { urls: signed.urls.map((u) => ({ ...u, expires_at: at + lifetime })) },
			});
		});
	const labels = Buffer.from(ipc([], [], { time_base: base }));
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			body: labels,
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
	return served;
}

/** The stage's view: one picture pixel a CSS pixel, the picture's origin `at` CSS pixels into the canvas, clear of the
 *  stage's overlays at its top left. */
const AT = { x: 64, y: 72 };

/** The bytes a 320 × 180 test film's frame holds in the ring, copied as its planes (`slotBytes`): what a test sizes a
 *  ring of so many frames by. */
export const FRAME_BYTES = 320 * 180 + 2 * 160 * 90;

/** The frame number drawn on the stage now, read from its pixels; null when the cells read as no number (a frame not
 *  drawn, or the stage cleared). */
/** The colours the stage draws at `points` of the picture (its own pixels, from its top left), the picture at 1:1
 *  where `drawnNumber` reads it: each `[r, g, b]` as the canvas shows it. */
export async function pictureColours(
	page: Page,
	points: readonly (readonly [number, number])[],
): Promise<number[][]> {
	await page.evaluate(
		(at) =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView({ zoom: 1, panX: at.x, panY: at.y }),
		AT,
	);
	const canvas = page.getByTestId('video-frame').getByTestId('image-stage-picture');
	const png = await canvas.screenshot();
	const cssWidth = (await canvas.boundingBox())?.width ?? 0;
	return page.evaluate(
		async ([bytes, at, points, cssWidth]) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const scratch = new OffscreenCanvas(bitmap.width, bitmap.height);
			const context = scratch.getContext('2d', { willReadFrequently: true });
			if (!context) return [];
			context.drawImage(bitmap, 0, 0);
			const scale = bitmap.width / (cssWidth || bitmap.width);
			return points.map(([x, y]) => {
				const px = context.getImageData(
					Math.round((at.x + x + 0.5) * scale),
					Math.round((at.y + y + 0.5) * scale),
					1,
					1,
				).data;
				return [px[0] ?? 0, px[1] ?? 0, px[2] ?? 0];
			});
		},
		[[...png], AT, points, cssWidth] as const,
	);
}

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

/** What the suite's hooks say of the film open now (`#lib/media/video/test-hooks.ts`). */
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
		open: number;
		maxOpen: number;
		made: number;
	};
	queued: number;
	error: string | null;
	shape: string | null;
	ring: {
		slots: number;
		made: number;
		held: number;
		bytes: number;
		budget: number;
		copy: 'i420' | 'nv12' | 'rgba';
	};
	/** Why a frame's planes could not be read, when one could not. */
	planesRefusal: string | null;
	/** Rings made again for another copy. */
	ringsMade: number;
	/** The pts of the frame being reached, else of the one shown. */
	current: number | null;
	steps: { ms: number; inRing: boolean }[];
	skipped: number;
	missed: number;
	drawnPlaying: number;
	drawn: number[];
	named: { seconds: number; seq: number; pts: number; drawn: boolean } | null;
	/** The clock's last answer while playing (`SmoothedClock.last`). */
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

/** The task the films' tests open: the demo's video, whose film is served from `e2e/films/` instead. */
export const FILM_TASK = '/projects/films/tasks/films-t1?project=films';
