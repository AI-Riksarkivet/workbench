/**
 * Large reads, found then fetched as chunks (`docs/design/data-path.md` §8).
 *
 * A door that answers something large answers a **manifest** first: one Arrow row per chunk, each naming its `id`, its
 * fragment and row range, its `bytes` on the wire and what a view picks it by (an atlas chunk's box, a recording
 * chunk's time). The page then fetches only the chunks its view needs, a few bytes at a time, and gives up those that
 * leave the view before they arrive ({@link ChunkReader}).
 *
 * A chunk's id fixes its bytes among the chunks of one source, so it is an entry of the page's store under both (its
 * address what the chunks are of and the id, its version the id): a chunk the store holds is never asked for again, and one it evicted is asked of the browser's HTTP
 * cache, which keeps it (`Cache-Control: private, max-age` of a year) and answers with no request.
 */
import type { Rows } from './rows';
import { store, type Entry } from './store';

/** The most bytes a page has in flight for one view at once: a fit view of the owner's largest atlas (145,175 points,
 *  five chunks of at most 1.35 MB, `docs/PERFORMANCE.md` § #79) in one round, so finding first costs no more round trips
 *  than reading it whole; and a bound past that, so a pan's new chunks are not queued behind a whole table's. One chunk is
 *  always let through, however large. */
const IN_FLIGHT_BYTES = 8 * 1024 * 1024;

/** A box in a view's data coordinates. */
export interface Box {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/** One chunk as its manifest lists it. */
export interface ChunkRef {
	id: string;
	fragment: number;
	start: number;
	end: number;
	/** The rows it reads: an atlas chunk's points are at most these (a row with no position is no point). */
	rows: number;
	/** Its body's bytes on the wire, as the manifest expects them: what the in-flight bound is counted in. */
	bytes: number;
	/** The box its points lie in, as drawn; null where the manifest gives none (the chunk then says it itself). */
	box: Box | null;
	/** The time its rows span; null where the manifest gives none. */
	time: { start: number; end: number } | null;
}

const num = (rows: Rows, name: string, i: number): number | null => {
	const value: unknown = rows.column(name)?.get(i);
	return value === null || value === undefined ? null : Number(value);
};

/** The chunks a manifest lists, in its order. */
export function chunksOf(manifest: Rows): ChunkRef[] {
	const out: ChunkRef[] = [];
	for (let i = 0; i < manifest.length; i++) {
		const minX = num(manifest, 'min_x', i);
		const minY = num(manifest, 'min_y', i);
		const maxX = num(manifest, 'max_x', i);
		const maxY = num(manifest, 'max_y', i);
		const tStart = num(manifest, 't_start', i);
		const tEnd = num(manifest, 't_end', i);
		out.push({
			id: String(manifest.column('id')?.get(i)),
			fragment: num(manifest, 'fragment', i) ?? 0,
			start: num(manifest, 'start', i) ?? 0,
			end: num(manifest, 'end', i) ?? 0,
			rows: num(manifest, 'rows', i) ?? 0,
			bytes: num(manifest, 'bytes', i) ?? 0,
			box:
				minX !== null && minY !== null && maxX !== null && maxY !== null
					? { minX, minY, maxX, maxY }
					: null,
			time: tStart !== null ? { start: tStart, end: tEnd ?? tStart } : null,
		});
	}
	return out;
}

/** Whether two boxes share any point (edges included). */
export function overlaps(a: Box, b: Box): boolean {
	return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

/**
 * Which of `wanted` (the chunks a view needs, most wanted first) to start fetching now: those neither held nor in
 * flight, in order, while the bytes in flight stay within `limit`; one is started whatever its size when none is in
 * flight. Stops at the first that does not fit, so a large chunk is not passed over for ever by smaller ones behind it.
 */
export function chunksToStart(
	wanted: readonly ChunkRef[],
	held: ReadonlySet<string>,
	inFlight: ReadonlyMap<string, number>,
	limit: number,
): ChunkRef[] {
	let used = 0;
	for (const bytes of inFlight.values()) used += bytes;
	let flying = inFlight.size;
	const start: ChunkRef[] = [];
	for (const ref of wanted) {
		if (held.has(ref.id) || inFlight.has(ref.id)) continue;
		if (flying > 0 && used + ref.bytes > limit) break;
		start.push(ref);
		used += ref.bytes;
		flying += 1;
	}
	return start;
}

/** What a reader fetches a chunk's body with: its bytes, or a throw (an abort through `signal` included). */
export type FetchChunk = (ref: ChunkRef, signal: AbortSignal) => Promise<Uint8Array>;

/**
 * The chunks one view reads: those it wants ({@link ChunkReader.want}) fetched within {@link IN_FLIGHT_BYTES}, those it
 * stopped wanting given up while in flight, and each arrived chunk handed to `onChunk` as a store entry the reader holds
 * until it is disposed or the chunk is {@link ChunkReader.release}d. A chunk `has` says its caller already has (its
 * values copied out of the entry) is neither taken nor fetched. `of` says what the chunks are of (a source's name, a
 * manifest's address): two readers share what the store holds only where it is the same.
 */
export class ChunkReader {
	readonly #kind: string;
	readonly #of: string;
	readonly #refs: readonly ChunkRef[];
	readonly #fetch: FetchChunk;
	readonly #onChunk: (ref: ChunkRef, entry: Entry) => void;
	readonly #onError: (ref: ChunkRef, error: unknown) => void;
	readonly #limit: number;
	readonly #has: (id: string) => boolean;
	readonly #held = new Map<string, () => void>();
	readonly #inFlight = new Map<string, { bytes: number; abort: AbortController }>();
	/** The chunks whose fetch failed: not asked again by this reader (its caller decides what a failure means). */
	readonly #failed = new Set<string>();
	#wanted: ChunkRef[] = [];
	#disposed = false;

	constructor(
		kind: string,
		of: string,
		refs: readonly ChunkRef[],
		fetch: FetchChunk,
		onChunk: (ref: ChunkRef, entry: Entry) => void,
		onError: (ref: ChunkRef, error: unknown) => void = () => {},
		{
			limit = IN_FLIGHT_BYTES,
			has = () => false,
		}: { limit?: number; has?: (id: string) => boolean } = {},
	) {
		this.#kind = kind;
		this.#of = of;
		this.#refs = refs;
		this.#fetch = fetch;
		this.#onChunk = onChunk;
		this.#onError = onError;
		this.#limit = limit;
		this.#has = has;
	}

	/** Read the chunks `inView` keeps, in the manifest's order: those already in the store at once, the rest fetched;
	 *  a chunk in flight that `inView` no longer keeps is given up. */
	want(inView: (ref: ChunkRef) => boolean): void {
		if (this.#disposed) return;
		this.#wanted = this.#refs.filter((ref) => inView(ref) && !this.#has(ref.id));
		const keep = new Set(this.#wanted.map((ref) => ref.id));
		for (const [id, flight] of this.#inFlight) {
			if (keep.has(id)) continue;
			this.#inFlight.delete(id);
			flight.abort.abort();
		}
		for (const ref of this.#wanted) {
			if (this.#held.has(ref.id)) continue;
			const entry = store.latest(this.#kind, this.#address(ref));
			if (entry) this.#take(ref, entry);
		}
		this.#pump();
	}

	/** Whether a chunk wanted is still to arrive; one that failed is not. */
	get outstanding(): boolean {
		return this.#wanted.some(
			({ id }) => !this.#held.has(id) && !this.#failed.has(id) && !this.#has(id),
		);
	}

	/** Let go of the chunk `id`: its entry is the store's to evict, and the chunk is taken again when it is wanted and
	 *  its caller no longer has it, from the store while it keeps it and else from the browser's cache. */
	release(id: string): void {
		this.#held.get(id)?.();
		this.#held.delete(id);
	}

	/** Give up every chunk in flight and let go of every one held. */
	dispose(): void {
		this.#disposed = true;
		for (const flight of this.#inFlight.values()) flight.abort.abort();
		this.#inFlight.clear();
		for (const release of this.#held.values()) release();
		this.#held.clear();
	}

	/** Where the store holds a chunk: its id is unique only among those of what it is `of`. */
	#address(ref: ChunkRef): string {
		return `${this.#of}\u0000${ref.id}`;
	}

	#take(ref: ChunkRef, entry: Entry): void {
		this.#held.set(ref.id, store.hold(entry));
		this.#onChunk(ref, entry);
	}

	#pump(): void {
		const inFlight = new Map([...this.#inFlight].map(([id, f]) => [id, f.bytes]));
		const held = new Set([...this.#held.keys(), ...this.#failed]);
		// A chunk its caller came to have since it was wanted is not counted against the bytes, or it would hold back the
		// ones behind it while nothing is in flight to start them later.
		const wanted = this.#wanted.filter((ref) => !this.#has(ref.id));
		for (const ref of chunksToStart(wanted, held, inFlight, this.#limit)) {
			const abort = new AbortController();
			this.#inFlight.set(ref.id, { bytes: ref.bytes, abort });
			void this.#fetch(ref, abort.signal).then(
				(bytes) => {
					if (this.#inFlight.get(ref.id)?.abort !== abort) return;
					this.#inFlight.delete(ref.id);
					if (this.#disposed) return;
					this.#take(ref, store.admit(this.#kind, this.#address(ref), ref.id, bytes));
					this.#pump();
				},
				(error: unknown) => {
					if (this.#inFlight.get(ref.id)?.abort !== abort) return;
					this.#inFlight.delete(ref.id);
					if (this.#disposed) return;
					this.#failed.add(ref.id);
					this.#onError(ref, error);
					// The bytes it held in flight are free for the chunks behind it.
					this.#pump();
				},
			);
		}
	}
}

/** Every chunk of `refs`, read within {@link IN_FLIGHT_BYTES} through `fetch`, in the manifest's order; the entries are
 *  held until `release` is called. */
export function readAllChunks(
	kind: string,
	of: string,
	refs: readonly ChunkRef[],
	fetch: FetchChunk,
): Promise<{ entries: Entry[]; release: () => void }> {
	return new Promise((resolve, reject) => {
		const got = new Map<string, Entry>();
		const reader = new ChunkReader(
			kind,
			of,
			refs,
			fetch,
			(ref, entry) => {
				got.set(ref.id, entry);
				if (got.size === refs.length)
					resolve({ entries: refs.map((r) => got.get(r.id)!), release: () => reader.dispose() });
			},
			(_ref, error) => {
				reader.dispose();
				reject(error);
			},
		);
		if (refs.length === 0) resolve({ entries: [], release: () => {} });
		else reader.want(() => true);
	});
}
