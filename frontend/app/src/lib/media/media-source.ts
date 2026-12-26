/**
 * A `<video>` or `<audio>` and its signed link. The element keeps ONE source while it plays: it fetches the media in
 * Range requests for as long as it plays, and swapping the source while it plays would restart it. A link is valid for
 * minutes, so a long item outlives it:
 *
 * - **Paused, the element is kept on a link that serves** (`keepServing`): when the link it holds falls due on the
 *   loader's clock, a fresh one is swapped in where the element stands, before a play or a seek asks it to fetch again.
 *   Chromium lets an idle paused player's resource go and fetches again when it is played (the dev estate's 89 KB film,
 *   read whole at open, fetched again on play after 324 s idle), so a link held past its life is a refused request.
 * - **Playing past its link**, the element's next Range request is refused, and it reports a network or source error.
 *   Then its holder asks for a fresh link and swaps it in, resuming at the same position and play state
 *   (`sourceRenewal`).
 *
 * The labeling canvas holds its element both ways; the dataset's player renews on the error alone.
 */
import { MIN_LIFETIME_S, RETRY_AFTER_S, type MediaLink } from '#lib/api/media-links.svelte.ts';
import { seekThrough, type SeekableMedia } from '@workbench/timeline/seek';

/** What of a media element a swap of its source keeps: its speed. */
interface Speeded {
	readonly playbackRate: number;
	defaultPlaybackRate: number;
}

/** What of a media element the swap reads and restores: put back by a seek past what the fresh source states, as the
 *  time line's seeks are (`seekThrough`). */
export interface MediaElementLike extends SeekableMedia, Speeded {
	/** The element's error, whose code says whether its link may have stopped serving. */
	readonly error?: { readonly code: number } | null;
	readonly paused: boolean;
	play(): Promise<void>;
}

/** Before its source is swapped: the load a new source starts sets the element's speed to its default one (the media
 *  load algorithm), so the default is made the speed the person chose. Its pitch rule (`preservesPitch`) is no part of
 *  that load and stays as it is. */
function keepSpeed(el: Speeded): void {
	el.defaultPlaybackRate = el.playbackRate;
}

/** Within this, two times are one (`seekThrough`'s own tolerance). */
const SAME = 1e-3;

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
			keepSpeed(el);
			swap(link.url);
			return true;
		} finally {
			renewing = false;
		}
	};
	return Object.assign(renew, { stayPaused: () => void (resume = false) });
}

/** What of a media element its keeper reads and listens to (`keepServing`). */
export interface KeptElement extends SeekableMedia, Speeded {
	readonly paused: boolean;
}

/** Where the element's link comes from: the url it holds, how long that serves before it is due (`MediaLinks.dueIn`;
 *  null when it holds for the page's life), the link that serves now (signed afresh by the loader once the held one is
 *  due), and the swap that makes a url the element's source at once (the holder flushes it into the DOM). */
export interface KeptSource {
	held(): string;
	dueIn(url: string): number | null;
	sign(): Promise<MediaLink | null>;
	swap(url: string): void;
}

/**
 * Keep a paused `el` on a link that serves: at the time its link falls due, and when it pauses or `page` is shown again
 * (a hidden page's timers are held back) with the link due, the link that serves now is swapped in, the element staying
 * where it stood and at the speed it had. A playing element is left its link. The function returned stops it.
 *
 * WHERE IT STOOD is set as its time at once, which a fresh source keeps as where it starts once it has read its
 * metadata (the default playback start position), and which anything moving it meanwhile (a step) replaces. Only where
 * that start was cut at the length the fresh source states (`seekThrough`: a stream that starts late) and nothing moved
 * it since is it sought on from there. A check that ends with no swap (no link could be signed, or the loader names the
 * one held) is made again no sooner than the loader asks a failed batch again (`RETRY_AFTER_S`).
 */
export function keepServing(
	el: KeptElement,
	source: KeptSource,
	page: EventTarget = document,
): () => void {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let swapping = false;
	/** The listener for the last swap's metadata: one at a time, a later swap's replacing it. */
	let landing: (() => void) | null = null;
	const unland = (): void => {
		if (landing !== null) el.removeEventListener('loadedmetadata', landing);
		landing = null;
	};
	const schedule = (floor = 0): void => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		const due = source.dueIn(source.held());
		if (due === null || stopped) return;
		timer = setTimeout(check, Math.max(due, floor) * 1000);
	};
	const swapIn = (url: string): void => {
		const at = el.currentTime;
		unland();
		keepSpeed(el);
		source.swap(url);
		el.currentTime = at;
		const land = (): void => {
			landing = null;
			// Cut at the length it states, and nothing moved it since: sought on as it states more.
			const cut = el.currentTime;
			if (at > cut + SAME && Math.abs(cut - el.duration) <= SAME) seekThrough(el, at);
		};
		landing = land;
		el.addEventListener('loadedmetadata', land, { once: true });
	};
	const check = (): void => {
		timer = null;
		if (stopped || swapping || !el.paused) return;
		const due = source.dueIn(source.held());
		if (due === null) return;
		if (due > 0) return schedule();
		swapping = true;
		let swapped = false;
		void source
			.sign()
			.then((link) => {
				if (stopped || !el.paused || link === null || link.url === null) return;
				if (link.url === source.held()) return;
				swapIn(link.url);
				swapped = true;
			})
			.finally(() => {
				swapping = false;
				schedule(swapped ? 0 : RETRY_AFTER_S);
			});
	};
	const onPause = (): void => check();
	const onShown = (): void => check();
	el.addEventListener('pause', onPause);
	page.addEventListener('visibilitychange', onShown);
	schedule();
	return () => {
		stopped = true;
		if (timer !== null) clearTimeout(timer);
		unland();
		el.removeEventListener('pause', onPause);
		page.removeEventListener('visibilitychange', onShown);
	};
}
