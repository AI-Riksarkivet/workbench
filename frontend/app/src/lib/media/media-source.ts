/**
 * A playing `<video>` or `<audio>` and its signed link. The element keeps ONE source while it plays: it
 * fetches the media in Range requests for as long as it plays, and swapping the source on every renewal
 * would restart it. A link is valid for minutes, so a long item outlives it: the element's next Range
 * request is refused, and the element reports a network or source error. Then, and only then, its
 * holder asks for a fresh link and swaps it in, resuming at the same position and play state
 * (`sourceRenewal`). The dataset's player and the labeling canvas both hold their element this way.
 */
import { MIN_LIFETIME_S, type MediaLink } from '#lib/api/media-links.svelte.ts';
import { seekThrough, type SeekableMedia } from './time/seek.ts';

/** What of a media element the swap reads and restores: put back by a seek past what the fresh source states, as the
 *  time line's seeks are (`seekThrough`). */
export interface MediaElementLike extends SeekableMedia {
	/** The element's error, whose code says whether its link may have stopped serving. */
	readonly error?: { readonly code: number } | null;
	readonly paused: boolean;
	play(): Promise<void>;
}

/** `MediaError.MEDIA_ERR_NETWORK` and `MEDIA_ERR_SRC_NOT_SUPPORTED`: how a refused Range request (an
 *  expired link answers 403) surfaces. A decode error or an abort is not the link's. */
const LINK_ERRORS = new Set([2, 4]);

/** The browser's monotonic clock, in seconds. */
const monotonic = (): number => performance.now() / 1000;

/** What an element's holder calls on the element's `error` (`sourceRenewal`). */
export interface SourceRenewal {
	/** Answers whether a fresh link was swapped in; when not, the error is the holder's to report. */
	(el: MediaElementLike): Promise<boolean>;
	/** The holder stopped the element itself (a press that holds a frame, a step): a renewal that has not yet put the
	 *  element back leaves it paused. The element cannot say so: it is already paused, by the browser. */
	stayPaused(): void;
}

/**
 * The renewal of one element's source. On the element's `error`, when the error may be its link's having stopped
 * serving, `sign` a fresh link (null, or a link with no url, when none can be signed or the element has moved on to
 * other media) and hand its url to `swap`, which sets it as the element's source. Once the fresh source's metadata
 * loads the element is put back where it was, and plays on if it was playing.
 *
 * WHETHER IT WAS PLAYING is read as the error is handled, before the signature is awaited: Chromium pauses an element
 * whose source failed right after it fires `error` (measured 2026-12-04 in the browser suite's Chromium: `error` with
 * `paused` false, `pause` 1 ms later, with no call to `pause()`), so a read after the signature says "paused" of an
 * element that was playing. What the holder asks of the element after that goes through `stayPaused`.
 *
 * AN ITEM OUTLIVES ANY NUMBER OF LINKS, so each link that served and then stopped is renewed like the first. A fresh
 * link that fails before half its own life did not expire: that failure is the media's, and signing again would loop.
 * Half, because the link's life is counted here from when it was swapped in and by the viewer from when it signed it,
 * a round trip earlier, so a link at the viewer's shortest life (`MIN_LIFETIME_S`) that expires on time fails a
 * little under that life by this clock. At most one signature per half-life is the bound on the loop.
 */
export function sourceRenewal(
	sign: () => Promise<MediaLink | null>,
	swap: (url: string) => void,
	now: () => number = monotonic,
): SourceRenewal {
	/** When the link the element holds was swapped in, and how long a failure of it is not an expiry. */
	let renewed: { at: number; floor: number } | null = null;
	let renewing = false;
	/** Whether the element plays on once the fresh source loads. */
	let resume = false;
	const renew = async (el: MediaElementLike): Promise<boolean> => {
		const code = el.error?.code;
		if (code === null || code === undefined || !LINK_ERRORS.has(code) || renewing) return false;
		if (renewed !== null && now() - renewed.at < renewed.floor) return false;
		renewing = true;
		const at = el.currentTime;
		resume = !el.paused;
		try {
			const link = await sign();
			if (link === null || link.url === null) return false;
			renewed = { at: now(), floor: (link.lifetime ?? MIN_LIFETIME_S) / 2 };
			el.addEventListener(
				'loadedmetadata',
				() => {
					seekThrough(el, at);
					if (resume) void el.play().catch(() => {});
				},
				{ once: true },
			);
			swap(link.url);
			return true;
		} finally {
			renewing = false;
		}
	};
	return Object.assign(renew, { stayPaused: () => void (resume = false) });
}
