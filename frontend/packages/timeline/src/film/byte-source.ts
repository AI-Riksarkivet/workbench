/**
 * The film's bytes, read for mediabunny by ranged GETs on the signed media link (ADR 0045, `docs/design/renderer.md` §4),
 * handed to it as a `CustomSource`, its public way to read from anywhere.
 *
 * - **A read none of what is held or on its way covers starts its own request, at its first byte, at once**, whatever
 *   else is in flight: a jump's far read is answered in one request's time, whatever is being read on from the start. A
 *   read inside a range on its way waits for that range's bytes to stream to it, and is answered as they arrive. Each
 *   request asks a closed range (`bytes=a-b`), cut short where bytes held or on their way begin.
 * - **How much a request asks** is set by where it starts. At a place no recent request reached (a jump, the file's
 *   start) it asks `JUMP_READ`; going on where a recent request ended, twice that request, from `MIN_READ` up to
 *   `MAX_READ`. A read that passes the middle of a request that has answered starts the next one where it ends (a
 *   read-ahead), so a film read on from one place never waits on a request's round trip once the first is under way. mediabunny reads with no
 *   prefetch of its own (`prefetchProfile: 'none'`) and keeps nothing (`maxCacheSize: 0`): this file is the one place
 *   the reading pattern and the bytes held are decided.
 * - **A read that starts a request cancels** (`AbortController`) every request nobody waits on: the place a jump left is
 *   not read on. mediabunny never gives up a read it made before its input is disposed, so a request a read waits on is
 *   never cancelled; at most as many are in flight as mediabunny reads at once (its two workers) and the read-aheads
 *   started since the last read that started a request.
 * - **What is held is bounded** (`CACHE_BYTES`, counted in the memory the pieces keep), the least recently read let go of
 *   first; a request cut short is held as a copy of what it brought, never as the buffer it asked for, and pieces that
 *   meet are joined up to `MAX_READ`.
 * - **The link is renewed before it lapses.** Every request asks the page's media links for the one that serves now
 *   (`serving`), which signs a new one shortly before the held one lapses (`#lib/api/media-links.svelte.ts`). A request
 *   refused all the same (401, 403, 410) is made again once on a fresh link (`renew`): the requests refused meanwhile
 *   wait for the same one, and a request refused on a link already renewed goes to the renewed one.
 * - **A server may answer less of a range than asked** (206 with a shorter `Content-Range`): the read goes on with
 *   another request where the answer ended. A body that fails part way after bringing some of what a read wants is asked
 *   for once more from where it stopped; a second failure is the read's. Anything but a 206 for the range asked is the
 *   read's failure, said with its status; a 416 names the file's size, and an empty file is said to be one.
 * - **A file outside its table may be replaced while it is read** (`lance_docs/lance/guide/blob.md` § Service access policy
 *   and external object caches): an answer from a file of another size, or under another tag, is refused, never joined to
 *   what is held. Bytes a table holds are answered `immutable`, under a tag of the version their link was signed at, which
 *   a renewed link may move: that tag tells nothing of them. A file in an object store is answered under no tag.
 */
import { CustomSource } from 'mediabunny';

/** A signed link to the file, and how to get one that serves. */
export interface LinkHolder {
	/** The link that serves now: the one held, or one signed anew when the held one is about to lapse; null when none
	 *  can be signed. */
	serving(): Promise<string | null>;
	/** A link signed now, for one the server refused; null when none can be signed. */
	renew(): Promise<string | null>;
}

/** The least a request going on from another asks for: a request cut short at bytes already held, or answered short
 *  by its server, is followed by one of at least this, so reading on is never a run of small requests. */
export const MIN_READ = 256 * 1024;

/** What a request at a new place (a jump, the file's start) asks for. Every request pays the media door's fixed cost
 *  before its first byte (5, 69 and 160 ms at 0, 20 and 50 ms of object-store latency, measured 2026-12-13, #105), and a
 *  keyframe's group is read on from by the read-ahead, so this is the most a jump reads that it may not use: measured
 *  on the owner's tv2 film (`perf/films.ts`' far jumps, each request answered 160 ms late), 1 MiB took 1.4 requests and
 *  1.8 MiB a jump and its frame in 556 ms, against 2.0 requests, 0.85 MiB and 655 ms at 256 KiB, and 1 request, 8 MiB
 *  and 620 ms at 8 MiB. */
export const JUMP_READ = 2 ** 20;

/** The most a request asks for: a film read on from one place pays the door's fixed cost once in this (13 s of a
 *  5 Mbit/s film), and a cold jump into 4K reads its group in 4 requests rather than the 6 a 2 MiB cap made (measured as
 *  above), while a jump away cancels at most this much in flight. */
export const MAX_READ = 8 * 2 ** 20;

/** The memory held between reads: the request being read through and its read-ahead at `MAX_READ`, and the place a jump
 *  left, so a step back over a jump is read again from here. mediabunny holds none of its own. */
export const CACHE_BYTES = 3 * MAX_READ;

/** How many recent requests a new one is held against to say whether it goes on from one of them. */
const RECENT = 4;

/** A response that says the link no longer serves. */
const refused = (status: number): boolean => status === 401 || status === 403 || status === 410;

/** What `answer` names its file by, where another may be put at its place. */
const tagOf = ({ headers }: Response): string | null =>
	/\bimmutable\b/.test(headers.get('cache-control') ?? '') ? null : headers.get('etag');

/** A range a request asked, as far as its answer said it reaches once it answered (`answered`). */
interface Span {
	readonly start: number;
	end: number;
	answered: boolean;
}

/** A request on its way: the range asked, its bytes as far as they have come (`got`), and the reads waiting on it. */
interface Request {
	readonly start: number;
	end: number;
	readonly span: Span;
	bytes: Uint8Array;
	got: number;
	readonly controller: AbortController;
	readonly waiters: Set<() => void>;
	done: boolean;
	error: unknown;
}

/** Bytes held: from `start`, last read at `used`. */
interface Held {
	readonly start: number;
	readonly bytes: Uint8Array;
	used: number;
}

const closed = (): Error => new Error('the film was closed');

/** The file's bytes on the link `link` serves. */
export class LinkBytes {
	readonly #link: LinkHolder;
	readonly #held: Held[] = [];
	#heldBytes = 0;
	#uses = 0;
	readonly #requests = new Set<Request>();
	/** The last requests started, newest last: where a read going on from one asks more. */
	readonly #recent: Span[] = [];
	#size: number | null = null;
	/** What tells the file from another put at its place, null where its server names nothing; unset until it answers. */
	#tag: string | null | undefined;
	#sizing: Promise<number> | null = null;
	#renewing: Promise<string | null> | null = null;
	/** The last link a request went to: used when none can be signed now and the held one may still serve, and the one
	 *  a refused request goes to when another request renewed it meanwhile. */
	#last: string | null = null;
	#disposed = false;

	constructor(link: LinkHolder) {
		this.#link = link;
	}

	/** The memory the held bytes keep: the sum of their buffers' sizes. */
	get held(): number {
		let sum = 0;
		for (const held of this.#held) sum += held.bytes.buffer.byteLength;
		return sum;
	}

	/** The requests on their way now. */
	get inFlight(): number {
		return this.#requests.size;
	}

	/** The file's size, from the first request's `Content-Range`, which reads the file's start. */
	size(): Promise<number> {
		this.#sizing ??= this.#read(0, 1).then(
			() => {
				if (this.#size === null) throw new Error('the file’s server named no size');
				return this.#size;
			},
			(error: unknown) => {
				this.#sizing = null;
				throw error;
			},
		);
		return this.#sizing;
	}

	/** The bytes from `start` to `end` (exclusive): at once when they are held, else once they arrive. */
	read(start: number, end: number): Uint8Array | Promise<Uint8Array> {
		if (this.#disposed) return Promise.reject(closed());
		if (!(start >= 0 && end >= start) || (this.#size !== null && end > this.#size))
			throw new RangeError(
				`no bytes ${start}–${end - 1} in a file of ${this.#size ?? 'unknown'} bytes`,
			);
		const piece = this.#piece(start, end);
		if (piece) {
			this.#ahead(end);
			return piece;
		}
		const out = new Uint8Array(end - start);
		if (this.#copy(out, start, start, end) === end) {
			this.#ahead(end);
			return out;
		}
		return this.#read(start, end);
	}

	dispose(): void {
		this.#disposed = true;
		for (const request of this.#requests) request.controller.abort();
		this.#held.length = 0;
		this.#heldBytes = 0;
		this.#recent.length = 0;
	}

	/** The bytes from `start` to `end` when one piece held or on its way holds them all. */
	#piece(start: number, end: number): Uint8Array | null {
		for (const held of this.#held)
			if (held.start <= start && end <= held.start + held.bytes.length) {
				held.used = this.#uses++;
				return held.bytes.subarray(start - held.start, end - held.start);
			}
		for (const request of this.#requests)
			if (request.start <= start && end <= request.start + request.got)
				return request.bytes.subarray(start - request.start, end - request.start);
		return null;
	}

	async #read(start: number, end: number): Promise<Uint8Array> {
		const out = new Uint8Array(end - start);
		let at = start;
		let retried = false;
		while (at < end) {
			if (this.#disposed) throw closed();
			const next = this.#copy(out, start, at, end);
			if (next > at) {
				at = next;
				continue;
			}
			let request: Request | undefined;
			for (const r of this.#requests)
				if (r.start <= at && at < r.end && !r.controller.signal.aborted) request = r;
			request ??= this.#start(at, end, true);
			const until = Math.min(end, request.end);
			const arrived = this.#wait(request, at, until);
			this.#ahead(end);
			await arrived;
			if (this.#disposed) throw closed();
			const reached = request.start + request.got;
			// An answer shorter than the range asked, ending at or before where this read is (it joined the request before the
			// server said how much it answers), reads on with a request of its own as soon as the answer says so, whatever
			// becomes of that answer after: its bytes and its failure are another read's.
			if (request.span.answered && request.end <= at) continue;
			if (!request.done || reached >= until) continue;
			// Ended short of what this read wants. With no bytes for it at all, its failure is the read's, and so is an answer
			// that covered it and brought none; a failure after bringing some is asked once more from where it stopped.
			if (request.error !== null) {
				if (reached <= at || retried) throw request.error;
				retried = true;
			} else if (reached <= at) throw new Error(`the file’s server answered no bytes at ${at}`);
		}
		return out;
	}

	/** Copy into `out` (the bytes from `start`) what is held or has come from `at` on, up to `end`; where it got to. */
	#copy(out: Uint8Array, start: number, at: number, end: number): number {
		const pieces: { from: number; bytes: Uint8Array; held?: Held }[] = [];
		for (const held of this.#held) pieces.push({ from: held.start, bytes: held.bytes, held });
		for (const r of this.#requests)
			pieces.push({ from: r.start, bytes: r.bytes.subarray(0, r.got) });
		for (let moved = true; moved && at < end;) {
			moved = false;
			for (const piece of pieces) {
				const last = Math.min(end, piece.from + piece.bytes.length);
				if (piece.from <= at && at < last) {
					out.set(piece.bytes.subarray(at - piece.from, last - piece.from), at - start);
					at = last;
					moved = true;
					if (piece.held) piece.held.used = this.#uses++;
				}
			}
		}
		return at;
	}

	/** Wait until `request` has brought its bytes up to `until` (or up to its end, where its answer said it ends sooner),
	 *  or ended, or said it ends at or before `from`, where the read waiting is. */
	#wait(request: Request, from: number, until: number): Promise<void> {
		const ready = (): boolean =>
			request.done ||
			request.end <= from ||
			request.start + request.got >= Math.min(until, request.end);
		if (ready()) return Promise.resolve();
		return new Promise((resolve) => {
			const check = (): void => {
				if (!ready()) return;
				request.waiters.delete(check);
				resolve();
			};
			request.waiters.add(check);
		});
	}

	/** Whether a held piece or a request on its way (not cancelled) holds byte `at`. */
	#covered(at: number): boolean {
		for (const held of this.#held)
			if (held.start <= at && at < held.start + held.bytes.length) return true;
		for (const r of this.#requests)
			if (r.start <= at && at < r.end && !r.controller.signal.aborted) return true;
		return false;
	}

	/** Where the first piece held, on its way, or brought by a cancelled request (held once it ends) after `at` begins:
	 *  where a request from `at` stops. */
	#next(at: number): number {
		let next = Infinity;
		for (const held of this.#held) if (held.start > at) next = Math.min(next, held.start);
		for (const r of this.#requests)
			if (r.start > at && (r.got > 0 || !r.controller.signal.aborted))
				next = Math.min(next, r.start);
		return next;
	}

	/** A read reaching `end`: when it passed the middle of a recent request that answered and whose end nothing covers
	 *  yet, the next request starts there. */
	#ahead(end: number): void {
		const size = this.#size;
		if (this.#disposed || size === null) return;
		const span = this.#recent.findLast((r) => r.start < end && end <= r.end);
		// Only from a request that answered: a server may answer less than was asked, and the next starts where it ended.
		if (
			!span?.answered ||
			2 * end < span.start + span.end ||
			span.end >= size ||
			this.#covered(span.end)
		)
			return;
		this.#start(span.end, span.end, false);
	}

	/** Start a request at `at` for at least the bytes to `end`, cut short where bytes held or on their way begin; a read's
	 *  own (`cancel`) cancels every request nobody waits on. */
	#start(at: number, end: number, cancel: boolean): Request {
		const size = this.#size ?? Infinity;
		if (at >= size) throw new RangeError(`no bytes at ${at} in a file of ${size} bytes`);
		if (cancel)
			for (const request of this.#requests)
				if (request.waiters.size === 0) request.controller.abort();
		const before = this.#recent.findLast((r) => r.start <= at && at <= r.end + MIN_READ);
		const ask = before
			? Math.min(Math.max(2 * (before.end - before.start), MIN_READ), MAX_READ)
			: JUMP_READ;
		const to = Math.min(Math.max(end, at + ask), size, this.#next(at));
		const span: Span = { start: at, end: to, answered: false };
		this.#recent.push(span);
		if (this.#recent.length > RECENT) this.#recent.shift();
		const request: Request = {
			start: at,
			end: to,
			span,
			bytes: new Uint8Array(0),
			got: 0,
			controller: new AbortController(),
			waiters: new Set(),
			done: false,
			error: null,
		};
		this.#requests.add(request);
		void this.#run(request);
		return request;
	}

	async #run(request: Request): Promise<void> {
		const signal = request.controller.signal;
		try {
			const answer = await this.#get(request.start, request.end, signal);
			const said = answer.headers.get('content-range') ?? '';
			const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(said);
			if (answer.status !== 206 || !range || Number(range[1]) !== request.start) {
				void answer.body?.cancel().catch(() => {});
				const whole = /^bytes \*\/(\d+)$/.exec(said);
				if (answer.status === 416 && whole) {
					this.#size ??= Number(whole[1]);
					throw new RangeError(
						this.#size === 0
							? 'the file is empty'
							: `the file ends at byte ${this.#size}, before ${request.start}`,
					);
				}
				throw new Error(
					`the file’s server answered ${answer.status} to a read of bytes ${request.start}–${request.end - 1}`,
				);
			}
			const size = Number(range[3]);
			const tag = tagOf(answer);
			if ((this.#size ?? size) !== size || (this.#tag === undefined ? tag : this.#tag) !== tag) {
				void answer.body?.cancel().catch(() => {});
				throw new Error('it was replaced by another while it was open: open the item again');
			}
			this.#size = size;
			this.#tag = tag;
			request.end = Math.min(request.end, Number(range[2]) + 1);
			request.span.end = request.end;
			request.span.answered = true;
			// A read that joined the request past where the answer now says it ends asks for its own bytes at once.
			for (const wake of request.waiters) wake();
			request.bytes = new Uint8Array(request.end - request.start);
			const reader = answer.body?.getReader();
			while (reader) {
				const { done, value } = await reader.read();
				if (done) break;
				const room = request.bytes.length - request.got;
				request.bytes.set(value.length > room ? value.subarray(0, room) : value, request.got);
				request.got += Math.min(value.length, room);
				for (const wake of request.waiters) wake();
			}
		} catch (error) {
			if (!signal.aborted) request.error = error;
		} finally {
			request.done = true;
			this.#requests.delete(request);
			if (!this.#disposed && request.got > 0)
				this.#hold(
					request.start,
					// A request cut short is held as a copy of what it brought: a view would keep the whole range's buffer.
					request.got === request.bytes.length
						? request.bytes
						: request.bytes.slice(0, request.got),
				);
			for (const wake of request.waiters) wake();
		}
	}

	/** A GET of the range on the link that serves now; refused, once more on the link renewed meanwhile, else on a fresh
	 *  one. */
	async #get(start: number, end: number, signal: AbortSignal): Promise<Response> {
		const init: RequestInit = { headers: { Range: `bytes=${start}-${end - 1}` }, signal };
		const url = (await this.#link.serving()) ?? this.#last;
		if (url === null) throw new Error('no link to the file could be signed');
		this.#last = url;
		const answer = await fetch(url, init);
		if (!refused(answer.status)) return answer;
		let next: string | null = this.#last;
		if (next === url) {
			this.#renewing ??= this.#link.renew().finally(() => (this.#renewing = null));
			next = await this.#renewing;
		}
		if (next === null || next === url) return answer;
		void answer.body?.cancel().catch(() => {});
		this.#last = next;
		return fetch(next, init);
	}

	/** Hold `bytes` from `start`, joined to a held piece it meets while the whole stays within `MAX_READ`, letting the
	 *  least recently read go past `CACHE_BYTES`. */
	#hold(start: number, bytes: Uint8Array): void {
		if (bytes.length === 0 || bytes.length > CACHE_BYTES) return;
		let piece: Held = { start, bytes, used: this.#uses++ };
		const before = this.#held.find((h) => h.start + h.bytes.length === start);
		const after = this.#held.find((h) => h.start === start + bytes.length);
		for (const other of [before, after]) {
			if (!other || other.bytes.length + piece.bytes.length > MAX_READ) continue;
			const [first, second] = other === before ? [other, piece] : [piece, other];
			const joined = new Uint8Array(first.bytes.length + second.bytes.length);
			joined.set(first.bytes);
			joined.set(second.bytes, first.bytes.length);
			this.#held.splice(this.#held.indexOf(other), 1);
			this.#heldBytes -= other.bytes.length;
			piece = { start: first.start, bytes: joined, used: piece.used };
		}
		this.#held.push(piece);
		this.#heldBytes += piece.bytes.length;
		while (this.#heldBytes > CACHE_BYTES) {
			let oldest = 0;
			for (let i = 1; i < this.#held.length; i += 1)
				if ((this.#held[i]?.used ?? 0) < (this.#held[oldest]?.used ?? 0)) oldest = i;
			const [gone] = this.#held.splice(oldest, 1);
			this.#heldBytes -= gone?.bytes.length ?? 0;
		}
	}
}

/** mediabunny's source for the file `link` serves. */
export function linkSource(link: LinkHolder): CustomSource {
	const bytes = new LinkBytes(link);
	return new CustomSource({
		getSize: () => bytes.size(),
		read: (start, end) => bytes.read(start, end),
		dispose: () => bytes.dispose(),
		prefetchProfile: 'none',
		maxCacheSize: 0,
	});
}
