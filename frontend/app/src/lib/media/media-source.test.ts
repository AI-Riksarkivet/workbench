import { describe, expect, it } from 'vitest';
import type { MediaLink } from '#lib/api/media-links.svelte.ts';
import { sourceRenewal, type MediaElementLike } from './media-source.ts';

// The swap a long item needs when its signed link stops serving, on a stand-in element and a stand-in signer whose
// links serve `ttl` seconds.

class Element extends EventTarget implements MediaElementLike {
	error: { code: number } | null = null;
	duration = Number.NaN;
	paused = true;
	#time = 0;
	/** The lengths the source states after each seek, as Chromium reads on through a stream that starts late. */
	reads: number[] = [];
	get currentTime(): number {
		return this.#time;
	}
	/** A seek: cut at the length the source states (Chromium's), then landed, the source stating more as it read on and
	 *  saying so. */
	set currentTime(t: number) {
		this.#time = Number.isFinite(this.duration) ? Math.min(t, this.duration) : t;
		const next = this.reads.shift();
		queueMicrotask(() => {
			if (next !== undefined) {
				this.duration = next;
				this.dispatchEvent(new Event('durationchange'));
			}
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
	/** The fresh source's metadata loads, from its start, stating `stated` (none unless given). */
	loads(stated = Number.NaN): void {
		this.duration = stated;
		this.#time = 0;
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
