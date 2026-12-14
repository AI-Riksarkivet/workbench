import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETRY_AFTER_S, type MediaLink } from '#lib/api/media-links.svelte.ts';
import { keepServing, sourceRenewal, type MediaElementLike } from './media-source.ts';

// The swap a long item needs when its signed link stops serving, on a stand-in element and a stand-in signer whose
// links serve `ttl` seconds.

class Element extends EventTarget implements MediaElementLike {
	error: { code: number } | null = null;
	duration = Number.NaN;
	paused = true;
	playbackRate = 1;
	defaultPlaybackRate = 1;
	preservesPitch = true;
	/** Whether a seek is on its way: from the seek until its `seeked`. */
	seeking = false;
	#time = 0;
	/** The seeks made on a source that has read its metadata. */
	seeks = 0;
	/** Set while a fresh source has not read its metadata: a time set then is where it starts (the default playback
	 *  start position), and reads back as that time, as Chromium's element does. */
	#startAt: number | null = null;
	/** The lengths the source states after each seek, as Chromium reads on through a stream that starts late. */
	reads: number[] = [];
	get currentTime(): number {
		return this.#startAt ?? this.#time;
	}
	/** A seek: cut at the length the source states (Chromium's), said (`seeking`), then landed, the source stating more as
	 *  it read on and saying so. Before a fresh source's metadata, where it starts. */
	set currentTime(t: number) {
		if (this.#startAt !== null) {
			this.#startAt = t;
			return;
		}
		this.seeks += 1;
		this.seeking = true;
		this.#time = Number.isFinite(this.duration) ? Math.min(t, this.duration) : t;
		const next = this.reads.shift();
		queueMicrotask(() => {
			this.dispatchEvent(new Event('seeking'));
			if (next !== undefined) {
				this.duration = next;
				this.dispatchEvent(new Event('durationchange'));
			}
			this.seeking = false;
			this.dispatchEvent(new Event('seeked'));
		});
	}
	plays = 0;
	async play(): Promise<void> {
		this.plays += 1;
		this.paused = false;
	}
	/** The source failed while it played: Chromium reports the error, then pauses the element. */
	failsPlaying(): void {
		this.error = { code: 2 };
		this.paused = false;
		queueMicrotask(() => (this.paused = true));
	}
	/** A source is set: the element starts loading it, from 0 until told otherwise, its speed the default one (the media
	 *  load algorithm). */
	emptied(): void {
		this.#time = 0;
		this.#startAt = 0;
		this.playbackRate = this.defaultPlaybackRate;
		this.duration = Number.NaN;
	}
	/** The fresh source's metadata loads, stating `stated` (none unless given): it seeks to where it was told to start,
	 *  cut at what it states, before `loadedmetadata` is heard. A source set by the holder's own render (one this
	 *  stand-in did not see set) loads from 0 at the default speed. */
	loads(stated = Number.NaN): void {
		if (this.#startAt === null) this.emptied();
		const start = this.#startAt ?? 0;
		this.#startAt = null;
		this.duration = stated;
		this.#time = Number.isFinite(stated) ? Math.min(start, stated) : start;
		this.dispatchEvent(new Event('loadedmetadata'));
	}
}

function signer(ttl: number | null) {
	const state = { signed: 0, down: false, swapped: [] as string[] };
	const sign = async (): Promise<MediaLink | null> =>
		state.down ? null : { url: `fresh-${(state.signed += 1)}`, lifetime: ttl };
	return { state, sign, swap: (url: string) => state.swapped.push(url) };
}

describe('renewing a media element’s source when its link stops serving', () => {
	it('signs a fresh link for a link error alone, resumes where it was and playing, as often as the item outlives a link', async () => {
		let clock = 0;
		const { state, sign, swap } = signer(300);
		const renew = sourceRenewal(sign, swap, () => clock);
		const el = new Element();
		el.currentTime = 30;

		// An abort, a decode error and no error are not the link's: nothing is signed.
		for (const code of [1, 3, null]) {
			el.error = code === null ? null : { code };
			expect(await renew(el)).toBe(false);
		}
		expect(state.signed).toBe(0);

		// The link stopped serving while it played: the browser has paused the element by the time the fresh link is
		// signed, and it plays on from where it was all the same.
		el.failsPlaying();
		expect(await renew(el)).toBe(true);
		el.loads();
		expect([state.swapped, el.currentTime, el.plays]).toEqual([['fresh-1'], 30, 1]);

		// Each link that served its life is renewed like the first; a paused element stays paused.
		el.paused = true;
		el.error = { code: 4 };
		clock = 300;
		expect(await renew(el)).toBe(true);
		el.loads();
		clock = 600;
		expect(await renew(el)).toBe(true);
		expect([state.swapped, el.plays]).toEqual([['fresh-1', 'fresh-2', 'fresh-3'], 1]);

		// No link can be signed: the error is the holder's to report, and the element keeps its source.
		clock = 900;
		state.down = true;
		expect(await renew(el)).toBe(false);
		expect(state.swapped).toHaveLength(3);
	});

	it('keeps the speed the person chose across the swap: the fresh source’s load sets the element’s speed to its default', async () => {
		const { sign, swap } = signer(300);
		const renew = sourceRenewal(sign, swap, () => 0);
		const el = new Element();
		el.playbackRate = 2;
		el.failsPlaying();
		expect(await renew(el)).toBe(true);
		el.loads();
		expect(el.playbackRate).toBe(2);
	});

	it('reports a fresh link that fails before half its own life, and renews one that expired at the viewer’s shortest', async () => {
		let clock = 0;
		// The shortest life a deployment may give a link (`VIEWER_MEDIA_URL_TTL_SECONDS` = 10).
		const { state, sign, swap } = signer(10);
		const renew = sourceRenewal(sign, swap, () => clock);
		const el = new Element();
		el.error = { code: 2 };
		expect(await renew(el)).toBe(true);

		// It fails 4 s on: no link expires that soon, so the failure is the media's, and signing again would loop.
		clock = 4;
		expect(await renew(el)).toBe(false);
		expect(state.signed).toBe(1);

		// It fails a moment before its 10 s by this clock (the viewer counted from when it signed, this from when the
		// answer was swapped in): it expired, and is renewed.
		clock = 9.5;
		expect(await renew(el)).toBe(true);
		expect(state.swapped).toEqual(['fresh-1', 'fresh-2']);
	});

	it('leaves the element paused when its holder stopped it while the fresh link was signed or loading', async () => {
		const { sign, swap } = signer(300);
		const renew = sourceRenewal(sign, swap, () => 0);
		const el = new Element();
		el.currentTime = 12;

		el.failsPlaying();
		const renewed = renew(el);
		// A press that holds a frame, a step: the holder wants the element still, and the browser's own pause hides
		// that from the element's state.
		renew.stayPaused();
		expect(await renewed).toBe(true);
		el.loads();
		expect([el.currentTime, el.plays]).toEqual([12, 0]);
	});

	it('puts the element back past what its fresh source states, seeking on as that source reads further', async () => {
		const { sign, swap } = signer(300);
		const renew = sourceRenewal(sign, swap, () => 0);
		const el = new Element();
		el.currentTime = 4.5;
		await Promise.resolve();

		el.error = { code: 2 };
		expect(await renew(el)).toBe(true);
		// The fresh source states 3.03 s, as the late-starting MP4 does in Chromium 159, and more with each seek.
		el.reads = [4.07, 4.88];
		el.loads(3.03);
		for (let i = 0; i < 6; i += 1) await Promise.resolve();
		expect(el.currentTime).toBe(4.5);
	});
});

describe('keeping a paused element on a link that serves', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	/** A loader holding one link at a time: `url` serves `due` seconds more, a sign past that names the next. */
	function loader(el: Element, due: number) {
		const state = { url: 'link-1', signed: 1, swapped: [] as string[], due };
		return {
			state,
			held: () => state.swapped.at(-1) ?? 'link-1',
			dueIn: (url: string) => (url === state.url ? state.due : 0),
			sign: async (): Promise<MediaLink> => {
				if (state.due <= 0) {
					state.url = `link-${(state.signed += 1)}`;
					state.due = 120;
				}
				return { url: state.url, lifetime: 300 };
			},
			swap: (url: string) => {
				state.swapped.push(url);
				el.emptied();
			},
		};
	}

	it('swaps a fresh link in when the held one falls due while paused, where the element stood, before anything asks it to fetch', async () => {
		const el = new Element();
		el.currentTime = 7.5;
		const page = new EventTarget();
		const l = loader(el, 6);
		const stop = keepServing(el, l, page);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(l.state.swapped).toEqual([]);
		l.state.due = 0;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(l.state.swapped).toEqual(['link-2']);
		expect(el.currentTime).toBe(7.5);
		expect(el.plays).toBe(0);
		// The next falls due on the fresh link's own schedule.
		l.state.due = 0;
		l.state.due = 0;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(l.state.swapped).toEqual(['link-2', 'link-3']);
		stop();
		l.state.due = 0;
		await vi.advanceTimersByTimeAsync(600_000);
		expect(l.state.swapped).toEqual(['link-2', 'link-3']);
	});

	it('keeps the speed the person chose across the swap', async () => {
		const el = new Element();
		el.playbackRate = 0.5;
		const l = loader(el, 0);
		keepServing(el, l, new EventTarget());
		await vi.advanceTimersByTimeAsync(0);
		expect(l.state.swapped).toEqual(['link-2']);
		el.loads(60);
		expect(el.playbackRate).toBe(0.5);
	});

	it('leaves the element where a step put it while the fresh source loaded', async () => {
		const el = new Element();
		el.currentTime = 7.5;
		const l = loader(el, 0);
		keepServing(el, l, new EventTarget());
		await vi.advanceTimersByTimeAsync(0);
		expect(l.state.swapped).toEqual(['link-2']);
		// A step three frames on, before the fresh source has read its metadata.
		el.currentTime = 7.6;
		el.loads(60);
		await vi.advanceTimersByTimeAsync(0);
		expect(el.currentTime).toBe(7.6);
	});

	it('puts the element back past what its fresh source states, once, however many swaps preceded its metadata, and not once stopped', async () => {
		const el = new Element();
		el.currentTime = 7.5;
		await vi.advanceTimersByTimeAsync(0);
		const l = loader(el, 0);
		const stop = keepServing(el, l, new EventTarget());
		await vi.advanceTimersByTimeAsync(0);
		// Due again before the first fresh source read its metadata: a second swap.
		l.state.due = 0;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(l.state.swapped).toEqual(['link-2', 'link-3']);
		// It states 3.03 s, and 8 s once sought: one seek cut short, one landed.
		el.seeks = 0;
		el.reads = [8];
		el.loads(3.03);
		await vi.advanceTimersByTimeAsync(0);
		expect([el.currentTime, el.seeks]).toEqual([7.5, 2]);

		// Stopped with a swap under way: nothing seeks once its metadata loads.
		l.state.due = 0;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(l.state.swapped).toEqual(['link-2', 'link-3', 'link-4']);
		stop();
		el.reads = [8];
		el.loads(3.03);
		await vi.advanceTimersByTimeAsync(0);
		expect([el.currentTime, el.seeks]).toEqual([3.03, 2]);
	});

	it('asks a signer that cannot sign again no sooner than a failed batch is asked again, and one that names the same link likewise', async () => {
		const el = new Element();
		const l = loader(el, 0);
		let asked = 0;
		keepServing(
			el,
			{
				...l,
				sign: async () => {
					asked += 1;
					return null;
				},
			},
			new EventTarget(),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(asked).toBeLessThanOrEqual(1 + 60 / RETRY_AFTER_S);
		expect(asked).toBeGreaterThan(1);

		const same = new Element();
		let named = 0;
		keepServing(
			same,
			{
				held: () => 'link-1',
				dueIn: () => 0,
				sign: async () => {
					named += 1;
					return { url: 'link-1', lifetime: 300 };
				},
				swap: () => {
					throw new Error('the same link is not swapped in');
				},
			},
			new EventTarget(),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(named).toBeLessThanOrEqual(1 + 60 / RETRY_AFTER_S);
	});

	it('leaves a playing element its link, and swaps when it pauses or the page is shown again with the link due', async () => {
		const el = new Element();
		el.paused = false;
		const page = new EventTarget();
		const l = loader(el, 0);
		keepServing(el, l, page);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(l.state.swapped).toEqual([]);
		el.paused = true;
		el.dispatchEvent(new Event('pause'));
		await vi.advanceTimersByTimeAsync(0);
		expect(l.state.swapped).toEqual(['link-2']);
		// A timer a hidden page held back: shown again, the due link is swapped at once.
		l.state.due = 0;
		page.dispatchEvent(new Event('visibilitychange'));
		await vi.advanceTimersByTimeAsync(0);
		expect(l.state.swapped).toEqual(['link-2', 'link-3']);
	});
});
