/**
 * The atlas's pictures, fetched (#45): the pictures the laid-out cells want, signed a chunk at a time through the
 * page's batched loader (`#lib/api/media.api.ts`, one `POST /api/signed-media` per chunk), downloaded at most
 * {@link MAX_IN_FLIGHT} at once from the same-origin signed link, and decoded off the main thread to a tile's size
 * (`createImageBitmap` with a resize). The camera decides what is wanted: `want` replaces the list (on a rest), and
 * `hold` stops starting more and abandons what left the view (on a move).
 *
 * ONE STATE PER KEY. A picture is unsigned (no entry), signing, signed (a link in hand), in flight (downloading or
 * decoding, with the one controller that aborts it), landed (handed over; the scatter's tiles hold it) or failed. A key
 * moves only from the state before, so a key wanted again while it is being signed or downloaded is not asked for
 * twice, and no more than the cap are ever in flight. A key whose picture a tile holds is not asked for (`holds`).
 * A link the viewer did not give (the item has no picture, or the viewer was briefly unreachable) is asked for again on
 * a later rest, through the page's loader, which answers a lasting refusal from what it holds and asks the viewer again
 * only once its own retry is due. A picture that could not be downloaded or decoded is not asked for again while the
 * switch is on; its point stays a dot.
 *
 * The signed link is its own permission and carries no token (as an `<img>`'s does), so it is fetched with the
 * plain `fetch`, same-origin, never through the DPoP seam.
 */
import type { MediaItem, MediaLink } from '#lib/api/media-links.svelte.ts';
import type { SpatialGrid } from './atlas-grid.ts';
import { perfWorkBegan, perfWorked } from '#lib/gpu/perf.ts';
import { MAX_IN_FLIGHT, SIGN_CHUNK, TILE_PX } from './atlas-thumbs.ts';

export interface ThumbWant {
	key: string;
	item: MediaItem;
}

/** What the scatter needs to draw a dataset's points as pictures: the spatial index and the decoded positions it
 *  lays them out by, each point's picture, and how a picture's link is signed. */
export interface ThumbsInput {
	grid: SpatialGrid;
	xs: Float32Array;
	ys: Float32Array;
	/** Point `i`'s picture, or null when it names none. */
	want: (i: number) => ThumbWant | null;
	sign: (item: MediaItem) => Promise<MediaLink>;
}

interface ThumbLoaderOptions {
	/** Sign one item's link; the asks made in one turn go to the viewer as one batch. */
	sign: (item: MediaItem) => Promise<MediaLink>;
	/** Whether a tile holds `key`'s picture already. */
	holds: (key: string) => boolean;
	/** A picture decoded to at most `TILE_PX` square; the receiver owns the bitmap and closes it. */
	loaded: (key: string, bitmap: ImageBitmap) => void;
	/** A picture that will not be drawn, and why. */
	failed: (key: string, detail: string) => void;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	decode?: (blob: Blob) => Promise<ImageBitmap>;
}

type InFlight = { phase: 'inflight'; url: string; abort: AbortController };
type Phase =
	| { phase: 'signing' }
	| { phase: 'signed'; url: string }
	| InFlight
	| { phase: 'landed' }
	| { phase: 'failed' }
	/** No link this time; asked again on the next rest. */
	| { phase: 'unlinked' };

/** A picture decoded to fit a tile, its aspect kept: one decode at the tile's width, again by height for a tall one. */
async function decodeToTile(blob: Blob): Promise<ImageBitmap> {
	const wide = await createImageBitmap(blob, { resizeWidth: TILE_PX, resizeQuality: 'medium' });
	if (wide.height <= TILE_PX) return wide;
	wide.close();
	return createImageBitmap(blob, { resizeHeight: TILE_PX, resizeQuality: 'medium' });
}

export class ThumbLoader {
	readonly #opts: ThumbLoaderOptions;
	readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
	readonly #decode: (blob: Blob) => Promise<ImageBitmap>;
	readonly #state = new Map<string, Phase>();
	/** What the laid-out cells want, nearest first. */
	#wanted: ThumbWant[] = [];
	#inFlight = 0;
	#signing = false;
	#held = false;
	#stopped = false;

	constructor(opts: ThumbLoaderOptions) {
		this.#opts = opts;
		this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
		this.#decode = opts.decode ?? decodeToTile;
	}

	hasFailed(key: string): boolean {
		return this.#state.get(key)?.phase === 'failed';
	}

	/** The camera rested: these pictures are wanted, nearest first; whatever else is in flight is abandoned. */
	want(wants: readonly ThumbWant[]): void {
		if (this.#stopped) return;
		this.#held = false;
		this.#wanted = wants.filter((w) => !this.#opts.holds(w.key));
		const wanted = new Set(this.#wanted.map((w) => w.key));
		for (const [key, state] of this.#state) {
			// No link last time, or landed and since evicted from its tile: asked for again.
			if (state.phase === 'unlinked' || (state.phase === 'landed' && !this.#opts.holds(key))) {
				this.#state.delete(key);
			} else if (!wanted.has(key) && (state.phase === 'signed' || state.phase === 'inflight')) {
				if (state.phase === 'inflight') this.#abandon(state);
				// The link is dropped here; the page's loader holds it while it serves.
				this.#state.delete(key);
			}
		}
		this.#pump();
	}

	/** The camera moved: start nothing until it rests, and abandon what `keep` no longer keeps. */
	hold(keep: (key: string) => boolean): void {
		this.#held = true;
		for (const [key, state] of this.#state) {
			if (state.phase === 'inflight' && !keep(key)) {
				this.#abandon(state);
				this.#state.set(key, { phase: 'signed', url: state.url });
			}
		}
	}

	/** Abandon everything: nothing more is signed, fetched or handed over. */
	stop(): void {
		this.#stopped = true;
		for (const state of this.#state.values()) if (state.phase === 'inflight') this.#abandon(state);
		this.#state.clear();
		this.#wanted = [];
	}

	/** Abort a download and give its slot back; the caller says what the key becomes. */
	#abandon(state: InFlight): void {
		state.abort.abort();
		this.#inFlight -= 1;
	}

	#pump(): void {
		if (this.#stopped || this.#held) return;
		for (const want of this.#wanted) {
			if (this.#inFlight >= MAX_IN_FLIGHT) break;
			const state = this.#state.get(want.key);
			if (state?.phase === 'signed') this.#download(want.key, state.url);
		}
		if (this.#signing) return;
		const waiting = this.#wanted.filter((w) => this.#state.get(w.key)?.phase === 'signed').length;
		const chunk = this.#wanted.filter((w) => !this.#state.has(w.key)).slice(0, SIGN_CHUNK);
		// The next chunk is signed while the downloads drain, so a slot rarely waits for a signature.
		if (chunk.length > 0 && waiting < MAX_IN_FLIGHT) void this.#signChunk(chunk);
	}

	async #signChunk(chunk: ThumbWant[]): Promise<void> {
		this.#signing = true;
		for (const want of chunk) this.#state.set(want.key, { phase: 'signing' });
		// Asked in one turn, so the page's loader sends them as one batch.
		const links = await Promise.all(
			chunk.map((want) =>
				this.#opts
					.sign(want.item)
					.catch((err: unknown): MediaLink => ({ url: null, detail: String(err) })),
			),
		);
		this.#signing = false;
		if (this.#stopped) return;
		chunk.forEach((want, index) => {
			if (this.#state.get(want.key)?.phase !== 'signing') return;
			const url = links[index]?.url;
			this.#state.set(want.key, url ? { phase: 'signed', url } : { phase: 'unlinked' });
		});
		this.#pump();
	}

	#download(key: string, url: string): void {
		const state: InFlight = { phase: 'inflight', url, abort: new AbortController() };
		this.#state.set(key, state);
		this.#inFlight += 1;
		/** Whether this download is still the key's: not abandoned, not replaced, not stopped. */
		const mine = (): boolean => !this.#stopped && this.#state.get(key) === state;
		void (async () => {
			try {
				const fetching = perfWorkBegan();
				const response = await this.#fetch(url, {
					signal: state.abort.signal,
					credentials: 'same-origin',
				});
				if (!response.ok) throw new Error(`the viewer answered ${response.status}`);
				const blob = await response.blob();
				perfWorked('tileFetches', fetching);
				const decoding = perfWorkBegan();
				const bitmap = await this.#decode(blob);
				perfWorked('imageDecodes', decoding);
				if (!mine()) {
					bitmap.close();
					return;
				}
				this.#inFlight -= 1;
				this.#state.set(key, { phase: 'landed' });
				this.#opts.loaded(key, bitmap);
			} catch (err) {
				// An abandoned download is not a failure: its slot was given back when it was abandoned.
				if (!mine()) return;
				this.#inFlight -= 1;
				this.#state.set(key, { phase: 'failed' });
				this.#opts.failed(key, err instanceof Error ? err.message : String(err));
			} finally {
				this.#pump();
			}
		})();
	}
}
