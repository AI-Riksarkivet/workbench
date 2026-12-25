/**
 * Signed media links, batched: every `<img>`, `<video>` and `<audio>` a page renders asks here for its
 * link, and the asks made in one turn of the event loop go to the viewer as ONE `POST
 * /api/signed-media` (at most {@link MAX_BATCH} items each, the viewer's own cap), the batching a
 * DataLoader does. Media elements send no token, so the link is the permission: the viewer resolves
 * each cell by the person's own read and signs a same-origin link valid for minutes (owner decision on
 * #9).
 *
 * LIFETIMES ARE RELATIVE. The viewer names when a link stops serving on ITS clock; the batch door turns
 * that into a lifetime against the answer's own `Date` (`lifetimeOf`, the age arithmetic of RFC 9111
 * § 4.2.3), and this loader counts it down on the browser's monotonic clock from when the answer
 * arrived. The browser's wall clock is never compared with the server's, so a skewed laptop neither
 * reuses a dead link nor re-signs a live one.
 *
 * A link is reused until shortly before it expires ({@link RENEW_BEFORE_S}), then signed again on the
 * next ask; past its expiry it is never handed out. A renewal that fails keeps the link it would have
 * replaced while that link still serves, and is asked again after {@link RETRY_AFTER_S}; an item whose batch got no
 * answer and that has no link is asked for again by the loader itself ({@link RETRIES}). What the
 * viewer answers for an item it cannot sign ("no payload for doc_id") holds for the page's life: a cell
 * that has no thumbnail does not grow one.
 *
 * Reading a link is reactive and has no side effect a render can see: an unknown link answers
 * `undefined` and is queued in plain (non-reactive) state, and the batch's answer lands in a
 * `SvelteMap`, which re-renders whoever asked.
 */
import { SvelteMap } from 'svelte/reactivity';
import { failureText, isPassing } from '../failure.ts';
import { reading } from './reading.ts';
import { isVersionGone } from './version-gone.svelte.ts';

/** The viewer's own cap on one batch (`signed_media.MAX_BATCH`). */
export const MAX_BATCH = 200;
/** A link this close to its expiry is signed again, so one handed out is good for at least this long. */
export const RENEW_BEFORE_S = 30;
/** A batch that failed whole (the viewer unreachable, or refusing) is asked again after this long. */
export const RETRY_AFTER_S = 10;
/** How many times such a batch is asked again by itself, each wait twice the one before: a picture nobody could sign
 *  while a pod was replaced comes by itself, and a viewer that stays away is left alone after a minute or so. */
const RETRIES = 3;
/** The shortest lifetime the viewer signs for (`VIEWER_MEDIA_URL_TTL_SECONDS` is at least 10). */
export const MIN_LIFETIME_S = 10;

/** One cell to sign, as the viewer's batch door names it: a document's media or thumbnail, an item's
 *  frame or that frame's thumbnail (its key after its document's, `DatasetView.keyFields`, each value as text), or any table's binary cell by
 *  its qualified table, column, Lance row id and the version its row was read at (`writtenVersion`) (a plain table's row). */
export type MediaItem =
	| { role: 'media' | 'thumbnail'; doc_id: string }
	| { role: 'frame' | 'frame_thumbnail'; doc_id: string; keys: string[]; frame_idx: number }
	| { role: 'cell'; table: string; column: string; row: number; version: string };

/** One item's answer: a same-origin link and how many seconds it serves from the answer's arrival, or
 *  why there is none. */
export type MediaLink =
	| { url: string; lifetime: number | null; size?: number | null }
	| { url: null; detail: string; gone?: boolean };

/** Sign one batch of one dataset's items at the versions `at` names (`versionsOf` its facts, joined by commas, as
 *  `reading.at` keys them; '' for the latest); one answer per item, in order. Throws when the batch failed. */
export type SignBatch = (dataset: string, at: string, items: MediaItem[]) => Promise<MediaLink[]>;

/**
 * How long a link serves, from the viewer's absolute `expires_at` and the `Date` its answer carries:
 * both are the viewer's clock, so their difference is the lifetime whatever the browser's clock says.
 * With no usable `Date`, the viewer's shortest lifetime is assumed, which renews early rather than
 * serving a dead link.
 */
export function lifetimeOf(expiresAt: number | null, served: string | null): number | null {
	if (expiresAt === null) return null;
	const at = served === null ? Number.NaN : Date.parse(served) / 1000;
	if (!Number.isFinite(at)) return MIN_LIFETIME_S;
	return Math.max(0, expiresAt - at);
}

interface Held {
	link: MediaLink;
	/** When the link stops serving (monotonic seconds); null for an answer that holds. */
	expiresAt: number | null;
	/** When to sign again (monotonic seconds); null holds it for the page's life. */
	renewAt: number | null;
}

interface Waiting {
	dataset: string;
	/** The versions the link is held for and signed at. */
	at: string;
	item: MediaItem;
	/** Who waits for this ask's answer; `fresh` for one that asked for a link signed now. */
	settle: Array<{ answer: (link: MediaLink) => void; fresh: boolean }>;
	/** How many times the loader has asked for it again by itself. */
	retries: number;
}

/** What a held link is keyed by: its dataset, the versions the page reads the dataset at, and its cell. */
type Keyed = [dataset: string, at: string, item: MediaItem];

/** No link, and why: `gone` where a version it was to be signed at is gone. */
const failedLink = (detail: string, gone: boolean): MediaLink =>
	gone ? { url: null, detail, gone } : { url: null, detail };

/** The browser's monotonic clock, in seconds. */
const monotonic = (): number => performance.now() / 1000;

export class MediaLinks {
	readonly #held = new SvelteMap<string, Held>();
	/** Asked for, not yet sent. Plain state: queuing must not be a change a render observes. */
	readonly #queue = new Map<string, Waiting>();
	/** Sent, not yet answered: asked again meanwhile, an item joins its batch instead of a new one. */
	readonly #inFlight = new Map<string, Waiting>();
	readonly #batches = new Set<Promise<void>>();
	readonly #sign: SignBatch;
	readonly #now: () => number;
	readonly #readingAt: (dataset: string) => string;
	#scheduled = false;

	/** `readingAt`: the versions the page reads a dataset at (`./reading.ts`). A link is held per those versions,
	 *  so one signed for a cell at older versions is never handed to a page read again at newer ones, and the links of
	 *  the versions a dataset was read at before are let go once its newer versions' first answer lands: nothing asks
	 *  for them again. */
	constructor(
		sign: SignBatch,
		now: () => number = monotonic,
		readingAt: (dataset: string) => string = (dataset) => reading.at(dataset),
	) {
		this.#sign = sign;
		this.#now = now;
		this.#readingAt = readingAt;
	}

	#keyOf(dataset: string, item: MediaItem): string {
		return JSON.stringify([dataset, this.#readingAt(dataset), item] satisfies Keyed);
	}

	/** Let go of `dataset`'s links held for versions other than `at`. */
	#forgetOthers(dataset: string, at: string): void {
		// A Map deletes safely under its own iteration.
		for (const key of this.#held.keys()) {
			const [heldDataset, heldAt] = JSON.parse(key) as Keyed;
			if (heldDataset === dataset && heldAt !== at) this.#held.delete(key);
		}
	}

	/** The link for `item` while it serves; asks the viewer when none is held, when the held one is due
	 *  for renewal, and when it expired. `undefined` until the viewer answers, and once a link expired. */
	link(dataset: string, item: MediaItem): MediaLink | undefined {
		const key = this.#keyOf(dataset, item);
		const held = this.#held.get(key);
		if (!held || (held.renewAt !== null && this.#now() >= held.renewAt))
			this.#ask(key, dataset, item);
		return this.#serving(held);
	}

	/** The link held for `item` while it serves, asking for none. */
	held(dataset: string, item: MediaItem): MediaLink | undefined {
		return this.#serving(this.#held.get(this.#keyOf(dataset, item)));
	}

	#serving(held: Held | undefined): MediaLink | undefined {
		return held && (held.expiresAt === null || this.#now() < held.expiresAt)
			? held.link
			: undefined;
	}

	/** A link for `item` that serves now, for a caller that sets a `src` itself; `fresh` signs a new one
	 *  even while the held one serves (a media element whose source stopped serving). A `fresh` ask whose
	 *  signing fails is answered with the failure, never with the link held: its caller holds that link
	 *  already and has seen it stop serving, whatever this loader's clock says of its life. */
	resolve(dataset: string, item: MediaItem, fresh = false): Promise<MediaLink> {
		const key = this.#keyOf(dataset, item);
		const held = this.#held.get(key);
		if (!fresh && held && (held.renewAt === null || this.#now() < held.renewAt)) {
			return Promise.resolve(held.link);
		}
		return new Promise((answer) => this.#ask(key, dataset, item, { answer, fresh }));
	}

	/** Seconds until the held link `url` is due to be signed again: 0 once it is, or when the loader holds it no more (a
	 *  renewal replaced it), null for a link that holds for the page's life. What a media element holding `url` times
	 *  its own renewal by (`keepServing`). */
	dueIn(url: string): number | null {
		for (const held of this.#held.values()) {
			if (held.link.url !== url) continue;
			return held.renewAt === null ? null : Math.max(0, held.renewAt - this.#now());
		}
		return 0;
	}

	/** Every batch sent so far has been answered. */
	async settled(): Promise<void> {
		while (this.#scheduled || this.#batches.size > 0) {
			await Promise.resolve();
			await Promise.all(this.#batches);
		}
	}

	#ask(
		key: string,
		dataset: string,
		item: MediaItem,
		settle?: Waiting['settle'][number],
		retries = 0,
	): void {
		const waiting = this.#queue.get(key) ?? this.#inFlight.get(key);
		if (waiting) {
			if (settle) waiting.settle.push(settle);
			return;
		}
		const [, at] = JSON.parse(key) as Keyed;
		this.#queue.set(key, { dataset, at, item, settle: settle ? [settle] : [], retries });
		if (this.#scheduled) return;
		this.#scheduled = true;
		queueMicrotask(() => this.#flush());
	}

	#flush(): void {
		this.#scheduled = false;
		// A batch is one dataset's items at one set of versions: a link is signed at the versions it is held for.
		const byReading = new Map<string, [string, Waiting][]>();
		for (const entry of this.#queue) {
			const [, waiting] = entry;
			const reading = JSON.stringify([waiting.dataset, waiting.at]);
			byReading.set(reading, [...(byReading.get(reading) ?? []), entry]);
			this.#inFlight.set(entry[0], waiting);
		}
		this.#queue.clear();
		for (const entries of byReading.values()) {
			const [, { dataset, at }] = entries[0]!;
			for (let start = 0; start < entries.length; start += MAX_BATCH) {
				const batch = entries.slice(start, start + MAX_BATCH);
				const sent = this.#send(dataset, at, batch).finally(() => this.#batches.delete(sent));
				this.#batches.add(sent);
			}
		}
	}

	async #send(dataset: string, at: string, batch: [string, Waiting][]): Promise<void> {
		let answers: MediaLink[];
		let failed: string | null = null;
		/** The batch was refused because a version it was signed at is gone (`isVersionGone`). */
		let gone = false;
		try {
			answers = await this.#sign(
				dataset,
				at,
				batch.map(([, waiting]) => waiting.item),
			);
		} catch (err) {
			answers = [];
			failed = failureText(err);
			gone = isVersionGone(err);
			if (!gone && isPassing(err)) this.#later(batch);
		}
		const now = this.#now();
		// Out of any render (a batch's answer): the versions this batch was asked at are the ones the page reads now.
		this.#forgetOthers(dataset, at);
		batch.forEach(([key, waiting], index) => {
			const answer = answers[index];
			let held: Held;
			let refused: string | null = null;
			if (failed !== null || answer === undefined) {
				refused = failed ?? 'the viewer named no link for this item';
				held = this.#failure(key, now, refused, gone);
			} else held = this.#answer(answer, now);
			this.#inFlight.delete(key);
			this.#held.set(key, held);
			for (const settle of waiting.settle)
				settle.answer(refused !== null && settle.fresh ? failedLink(refused, gone) : held.link);
		});
	}

	/** Ask again, later, for what of `batch` still has no link then. */
	#later(batch: [string, Waiting][]): void {
		const retries = batch[0]![1].retries;
		if (retries >= RETRIES) return;
		setTimeout(
			() => {
				for (const [key, { dataset, item }] of batch) {
					const held = this.#held.get(key);
					if (held?.link.url === null && held.renewAt !== null)
						this.#ask(key, dataset, item, undefined, retries + 1);
				}
			},
			RETRY_AFTER_S * 1000 * 2 ** retries,
		);
	}

	/** A renewal that failed keeps the link it would have replaced while that link serves, and is asked
	 *  again later; with none to keep, the failure is the answer until then. */
	#failure(key: string, now: number, detail: string, gone: boolean): Held {
		const prior = this.#held.get(key);
		if (prior && prior.link.url !== null && (prior.expiresAt === null || now < prior.expiresAt)) {
			return { ...prior, renewAt: now + RETRY_AFTER_S };
		}
		return { link: failedLink(detail, gone), expiresAt: null, renewAt: now + RETRY_AFTER_S };
	}

	#answer(answer: MediaLink, now: number): Held {
		if (answer.url === null || answer.lifetime === null) {
			return { link: answer, expiresAt: null, renewAt: null };
		}
		const expiresAt = now + answer.lifetime;
		// A short-lived link (the viewer's TTL may be as low as 10 s) renews half-way through its life,
		// and never at once: the answer re-renders whoever asked, and a renewal due on that render would
		// ask again in a loop.
		const renewAt = Math.max(expiresAt - RENEW_BEFORE_S, now + answer.lifetime / 2, now + 1);
		return { link: answer, expiresAt, renewAt };
	}
}
