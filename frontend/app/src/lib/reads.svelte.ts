/**
 * The app's data layer: the browser-side builders of its reads — `query` (a cached, refreshable read), `stored` (one
 * whose answer lives in the page's store) and `query.live` (a cursor that advances). Each `*.api.ts` module declares
 * its reads with them, a write being a plain function whose outcome is told on the page it was made on, and every one
 * reaches its service's door same-origin with the signed-in person's DPoP-bound token (`#lib/api/client.ts`). A
 * component holds a read as `await read()`, `read().current`, `read().refresh()`, and a live cursor as
 * `live().current` and `live().error`.
 *
 * Semantics a caller relies on:
 *  - Calling a read with the same arguments returns the SAME instance, so a write's
 *    `void read().refresh()` updates every holder of that read.
 *  - A call deduplicates a burst (a read settled within {@link FRESH_MS} is reused) and otherwise
 *    re-reads, so opening a page shows the estate as it is now rather than a cached answer.
 *  - A failing read rejects (`error(403, …)` included) and leaves `.current` as it was.
 *  - Reads that overlap answer once, as the one started last does: whoever awaits a read, or a refresh of it, that
 *    another overtook (a live change, a write's own refresh) waits for the later one, and then finds in `.current` an
 *    answer no older than the one they asked for.
 *  - A read the session was refused for (an `ApiResult` with `sessionRefused`) leaves a `.current` that held an answer
 *    as it was: the page behind the shell's one prompt to sign in again keeps what it showed, rather than turning into
 *    an error. A read that never had an answer takes the refusal, so the page can say why it has nothing.
 *  - `read().reread()` reads again behind the page's back (a live change, the reader's return to the window): an
 *    attempt that got no answer, or a service's own failure, leaves a `.current` that held an answer as it was and is
 *    held as `.behind` until a read answers, so the page keeps what it shows (a canvas its unsaved edits) and says it
 *    could not be read again. A refusal that is about the reader (401, 403, 404) replaces `.current` as any read's does.
 *  - `read().ms` is how long the read that answered `.current` took, from its start to its answer parsed: the time a
 *    panel's footer gives the read behind what it shows. A read of this layer is measured here, at its one seam, and a
 *    caller that awaits one takes its time with its answer (`timedRead`), so a read two callers share is not measured
 *    again as the wait for one already answered. A read made outside this layer is measured the same way by `timed`;
 *    a map's chunks, which arrive one by one, are measured by the atlas from its first fetch to its last arrival.
 *  - A read declared with the `signal` its run is given ends its request once nobody has a use for it: a newer one
 *    overtook it, or the last view stopped showing it and nobody awaits it (`timedRead`'s own `signal` says when a caller
 *    stops). It is no failure, and the read is begun again as soon as a view shows it or a caller awaits it.
 *  - Calling a read never makes the CALLER depend on the read's own bookkeeping: an effect that calls
 *    `read()` must not re-run because that read started or settled (its `loading`), or a refresh from
 *    anywhere would re-run every effect that once asked for it.
 *
 * A DATA answer (Arrow: rows, hits, a graph, a waveform) is declared with `stored`, not `query`: its value is an
 * entry of the page's one store (`@workbench/arrow/store`, `docs/design/data-path.md` §7) or what was derived
 * from one, and the read HOLDS that entry while a view shows it (reads `.current` or awaits the read in a reactive
 * context), so the store's eviction never drops what is on screen. Its instances live only while the store keeps their
 * entry or a view holds them: the store's budget bounds them, where `query`'s map of control answers is unbounded.
 */
import { error } from '@sveltejs/kit';
import { reading } from '#lib/api/reading.ts';
import { store, type Entry } from '@workbench/arrow/store';
import { untrack } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { mayPass } from './failure.ts';

/** A read settled this recently is reused by the next call instead of read again. */
const FRESH_MS = 1000;

type Validated<Out> =
	| { value: Out; issues?: undefined }
	| { issues: readonly { message: string }[] };

/** The Standard Schema surface (valibot implements it): what a caller passes is the schema's INPUT,
 *  what the function receives is its OUTPUT, defaults applied. */
type StandardSchema<In, Out> = {
	readonly '~standard': {
		validate: (value: unknown) => Validated<Out> | Promise<Validated<Out>>;
		readonly types?: { readonly input: In; readonly output: Out } | undefined;
	};
};

async function validated<Out>(
	schema: StandardSchema<unknown, Out> | 'unchecked',
	input: unknown,
): Promise<Out> {
	if (schema === 'unchecked') return input as Out;
	const result = await schema['~standard'].validate(input);
	if (result.issues) error(400, result.issues.map((issue) => issue.message).join('; '));
	return result.value;
}

/** Whether a read's value is a failed `ApiResult` that the session was refused for. */
function sessionRefused(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		'sessionRefused' in value &&
		value.sessionRefused === true
	);
}

/** Whether a read's value is a failed `ApiResult` that says nothing of the reader's right to what was asked: no answer
 *  came (status 0), the service failed (5xx), or it asked to be asked later (429). */
function unreached(value: unknown): value is { ok: false; status: number; detail: string } {
	if (typeof value !== 'object' || value === null || !('ok' in value) || value.ok !== false)
		return false;
	return 'status' in value && typeof value.status === 'number' && mayPass(value.status);
}

/** Whether a read's value is an answer worth keeping: anything but a failed `ApiResult`. */
function answered(value: unknown): boolean {
	if (value === undefined) return false;
	return !(typeof value === 'object' && value !== null && 'ok' in value && value.ok === false);
}

/** The store's entry a read's value was made from: the value itself, or an `ApiResult`'s data. */
function entryOfValue(value: unknown): Entry | null {
	const direct = store.entryOf(value);
	if (direct !== null || typeof value !== 'object' || value === null || !('data' in value))
		return direct;
	return store.entryOf(value.data);
}

/** `promise` as a `Promise<void>` that rejects for whoever awaits it, and is no unhandled rejection for a caller that
 *  does not: a holder of the read sees its failure in `.error`. */
function settledQuietly(promise: Promise<unknown>): Promise<void> {
	const settled = promise.then(() => undefined);
	settled.catch(() => {});
	return settled;
}

/** What a run is given: the signal that ends its request ({@link Query}). A run that takes it can be ended. */
interface Way {
	readonly signal: AbortSignal;
}

/** One read, held. It is a Promise of its latest read; what is reactive is `.current`, `.error` and
 *  `.loading`. The promise itself is a plain field, so an effect that awaits a read does not come to
 *  depend on it and re-run when the read is refreshed elsewhere.
 *
 *  While a view reads `.current` or awaits the read, the read holds the store's entry its value was made from (none
 *  for a control answer), and lets it go when no view does. */
export class Query<T> implements Promise<T> {
	/** The run under way: what ends it, and whether it can be ended (it took the signal). */
	#under: { stop: AbortController; stoppable: boolean } | null = null;
	/** Ended with nobody waiting: the next to show or await the read begins it again. */
	#abandoned = false;
	/** Awaited outside a view, by a caller that never says it stopped waiting. */
	#awaited = false;
	/** The callers that wait and will say when they stop ({@link until}). */
	#waiting = 0;
	#current = $state.raw<T | undefined>(undefined);
	/** The entry `current` was made from, and the hold on it while a view watches. */
	#entry: Entry | null = null;
	#release: (() => void) | null = null;
	watched = false;
	/** Told when the last view stops watching. */
	onUnwatched: (() => void) | null = null;
	/** Told when the latest read ends with no answer: it failed, or was abandoned. */
	onUnanswered: (() => void) | null = null;
	#watch = createSubscriber(() => {
		this.watched = true;
		this.#holdEntry();
		if (this.#abandoned) this.touch();
		return () => {
			this.watched = false;
			this.#release?.();
			this.#release = null;
			this.#abandonUnused();
			this.onUnwatched?.();
		};
	});

	get current(): T | undefined {
		this.#watch();
		return this.#current;
	}

	set current(value: T | undefined) {
		this.#current = value;
		const entry = entryOfValue(value);
		if (entry === this.#entry) return;
		const before = this.#release;
		this.#entry = entry;
		this.#release = null;
		if (this.watched) this.#holdEntry();
		before?.();
	}

	/** The entry the value was made from, while the store keeps it. */
	get entry(): Entry | null {
		return this.#entry;
	}

	#holdEntry(): void {
		if (this.#entry !== null && this.#release === null) this.#release = store.hold(this.#entry);
	}

	error = $state.raw<unknown>(undefined);
	loading = $state(false);
	/** How long the read that answered `current` took, in milliseconds, from its start to its answer parsed (the
	 *  function the read was declared with, its request and its decoding): what a panel's footer says of the read behind
	 *  what it shows. Null until a read answers; a read that leaves `current` as it was leaves this as it was too. */
	ms = $state<number | null>(null);
	/** Why the last `reread` left `current` as it was (the failed answer's own words), until a read answers. */
	behind = $state.raw<string | null>(null);
	#run: (way: Way) => Promise<T>;
	#promise: Promise<T>;
	#settledAt = 0;
	/** Which start is the latest. Only the latest writes `current`, `error` and `loading`: a refresh
	 *  started while an older read is in flight supersedes it, and the older answer, however late it
	 *  lands, must not overwrite the newer one or clear `loading` while the newer is still out. The older
	 *  one's promise settles as the newer's does. */
	#generation = 0;
	/** The read a call (`read()`) started that has not been asked yet, while it has not: a `refresh` in the same turn is
	 *  this read, never a second one beside it. Once asked it is a read of what stood then, and a refresh asks again. */
	#starting: { background: boolean } | null = null;

	constructor(run: (way: Way) => Promise<T>) {
		this.#run = run;
		this.#promise = this.#begin();
	}

	/** Start a read for a call: its run is asked in a later turn of the microtask queue (`#start`). */
	#begin(): Promise<T> {
		const starting = { background: false };
		this.#starting = starting;
		return this.#start(starting);
	}

	/** Start a read, or take the one this turn's call started, as a read behind the page's back or not. */
	#again(background: boolean): Promise<void> {
		if (this.#starting !== null) this.#starting.background = background;
		else this.#promise = this.#start({ background });
		return settledQuietly(this.#promise);
	}

	#start(how: { background: boolean }): Promise<T> {
		const generation = ++this.#generation;
		const latest = (): boolean => generation === this.#generation;
		this.#under?.stop.abort();
		const under = { stop: new AbortController(), stoppable: false };
		this.#under = under;
		this.#abandoned = false;
		this.loading = true;
		const started = performance.now();
		const asked = Promise.resolve().then(() => {
			this.#starting = null;
			return this.#run({
				get signal() {
					under.stoppable = true;
					return under.stop.signal;
				},
			});
		});
		const promise: Promise<T> = asked.then(
			(value) => {
				if (!latest()) return this.#promise === promise ? value : this.#promise;
				const kept = how.background && unreached(value) && answered(this.current);
				this.behind = kept ? value.detail : null;
				if (!kept && !(sessionRefused(value) && answered(this.current))) {
					this.current = value;
					this.ms = performance.now() - started;
				}
				this.error = undefined;
				this.#settled();
				return value;
			},
			(err: unknown) => {
				if (!latest() && this.#promise !== promise) return this.#promise;
				if (!latest()) throw err; // Abandoned, and not begun again.
				this.error = err;
				this.#settled();
				this.onUnanswered?.();
				throw err;
			},
		);
		// A read nobody awaits must not surface as an unhandled rejection; holders see `.error`.
		promise.catch(() => {});
		return promise;
	}

	#settled(): void {
		this.loading = false;
		this.#under = null;
		this.#awaited = false;
		this.#settledAt = Date.now();
	}

	/** End the run under way, where it can be ended, once no view shows it and nobody waits for it. */
	#abandonUnused(): void {
		const under = this.#under;
		if (!under?.stoppable || this.watched || this.#awaited || this.#waiting > 0) return;
		this.#generation += 1;
		this.#settled();
		this.#settledAt = 0;
		this.#abandoned = true;
		under.stop.abort();
		this.onUnanswered?.();
	}

	/** What a caller awaits: the latest read, begun again where it was abandoned. */
	#wanted(): Promise<T> {
		this.#watch();
		if (this.#abandoned) untrack(() => this.touch());
		if (!$effect.tracking() && this.loading) this.#awaited = true;
		return this.#promise;
	}

	/** Its answer, for a caller that stops waiting once `signal` is aborted: a read nobody else has a use for ends then. */
	async until(signal: AbortSignal): Promise<T> {
		signal.throwIfAborted();
		if (this.#abandoned) this.touch();
		const stopped = Promise.withResolvers<never>();
		const stop = (): void => stopped.reject(signal.reason);
		signal.addEventListener('abort', stop, { once: true });
		this.#waiting += 1;
		try {
			return await Promise.race([this.#promise, stopped.promise]);
		} finally {
			signal.removeEventListener('abort', stop);
			this.#waiting -= 1;
			this.#abandonUnused();
		}
	}

	/** Read again; holders of this instance see the new value. A caller that awaits it meets its failure; one that does
	 *  not (`void read.refresh()`) leaves it to `.error`, never an unhandled rejection. */
	refresh(): Promise<void> {
		return this.#again(false);
	}

	/** Read again behind the page's back: an attempt that did not reach an answer leaves `current` as it was and says
	 *  why in `behind` (the module's note on `reread`). Its failure is met as {@link refresh}'s is. */
	reread(): Promise<void> {
		return this.#again(true);
	}

	/** Re-read unless a read is in flight or settled within {@link FRESH_MS}. */
	touch(): void {
		if (this.loading || Date.now() - this.#settledAt < FRESH_MS) return;
		this.#promise = this.#begin();
	}

	// A read IS a promise of its latest value, as a SvelteKit remote query is: `await read()` is how a
	// page holds it, and that is the point rather than an accident.
	// oxlint-disable-next-line unicorn/no-thenable
	get then(): Promise<T>['then'] {
		const promise = this.#wanted();
		return promise.then.bind(promise);
	}

	get catch(): Promise<T>['catch'] {
		const promise = this.#wanted();
		return promise.catch.bind(promise);
	}

	get finally(): Promise<T>['finally'] {
		const promise = this.#wanted();
		return promise.finally.bind(promise);
	}

	readonly [Symbol.toStringTag] = 'Query';
}

/** Await a read of this layer and take, with its answer, how long the read that answered took (`ms`): not the wait,
 *  which is nothing for a read already answered. The caller stops waiting once `signal` is aborted. */
export async function timedRead<T>(
	read: Query<T>,
	signal?: AbortSignal,
): Promise<{ value: T; ms: number | null }> {
	const value = await (signal ? read.until(signal) : read);
	return { value, ms: read.ms };
}

/** Run a read made outside this layer (a search with an image, an atlas selection's rows) and say how long it took,
 *  measured as a `query`'s is: from its start to its answer parsed. */
export async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
	const started = performance.now();
	const value = await run();
	return { value, ms: performance.now() - started };
}

/** A new read, its state owned by a derived of its own rather than by whichever one asked for it first. Svelte does not
 *  run a derived again for state made inside it (with `experimental.async`, as this app is built; without it, no reaction
 *  at all), so a read first made by a component's prop or `{@const}` (a tile asking for its dataset's descriptor) would
 *  never show its answer. */
function made<T>(make: () => T): T {
	const instance = $derived(make());
	// Read once and kept by the caller: the derived never runs again.
	// svelte-ignore state_referenced_locally
	return instance;
}

const keyOf = (args: unknown[]): string => JSON.stringify(args);

/** A data read's identity: its arguments, and, where they name the dataset whose page is shown, the versions that page
 *  reads it at (`#lib/api/reading.ts`), which its request names too. So an answer read at other versions is never served
 *  for these, however soon the page moved between them. */
function readKey(args: unknown[]): string {
	const input = args[0];
	const dataset =
		typeof input === 'object' && input !== null && 'dataset' in input ? input.dataset : null;
	return keyOf(typeof dataset === 'string' ? [...args, reading.at(dataset)] : args);
}

type Read<A extends unknown[], T> = (...args: A) => Query<T>;

/** A read declared by `query`, which can also let go of the instances it holds for arguments no page reads any more. */
type QueryRead<A extends unknown[], T> = Read<A, T> & {
	/** Forget each instance whose arguments `stale` picks: a later call with them reads afresh. For arguments that
	 *  nothing can read any more (a dataset's versions a page moved past), never ones a view may still refresh. */
	forget(stale: (...args: A) => boolean): void;
	/** The read for these arguments as it is held, never read again for being asked: for a caller that needs what the
	 *  page already shows by. Started where none is held. */
	held(...args: A): Query<T>;
};

/** Declare a read. With a schema first, the argument is validated before the read runs. */
export function query<T>(run: (way: Way) => Promise<T>): QueryRead<[], T>;
export function query<In, Out, T>(
	schema: StandardSchema<In, Out>,
	run: (input: Out, way: Way) => Promise<T>,
): QueryRead<[In], T>;
export function query<I, T>(
	schema: 'unchecked',
	run: (input: I, way: Way) => Promise<T>,
): QueryRead<[I], T>;
export function query(
	...declared:
		| [(way: Way) => Promise<unknown>]
		| [
				StandardSchema<unknown, unknown> | 'unchecked',
				(input: unknown, way: Way) => Promise<unknown>,
		  ]
): QueryRead<unknown[], unknown> {
	// Unbounded but for `forget`, on purpose. Same arguments, same instance is what lets a write's
	// `read().refresh()` reach every holder; evicting an instance a component still holds would leave
	// that holder on a copy no refresh reaches. The map lives one page life (tokens are in memory, so a
	// reload starts a new one) and grows by the distinct argument sets a person opens in it, less those
	// its declarer forgets as no longer readable.
	const instances = new Map<string, { args: unknown[]; instance: Query<unknown> }>();
	const [schema, run] =
		declared.length === 1
			? (['unchecked', (_: unknown, way: Way) => declared[0](way)] as const)
			: declared;
	const at = (args: unknown[], held: (instance: Query<unknown>) => void) =>
		untrack(() => {
			const key = keyOf(args);
			const kept = instances.get(key);
			if (kept) {
				held(kept.instance);
				return kept.instance;
			}
			const instance = made(
				() => new Query(async (way) => run(await validated(schema, args[0]), way)),
			);
			instances.set(key, { args, instance });
			return instance;
		});
	const read = (...args: unknown[]) => at(args, (instance) => instance.touch());
	return Object.assign(read, {
		held: (...args: unknown[]) => at(args, () => {}),
		forget(stale: (...args: unknown[]) => boolean): void {
			for (const [key, held] of instances) if (stale(...held.args)) instances.delete(key);
		},
	});
}

/**
 * Declare a data read: as `query`, with the answer's entry in the page's store held while a view shows it. An instance
 * is kept while its entry is in the store or a view watches it, and forgotten with the entry otherwise, so the
 * instances a page makes are bounded by the store's budget rather than by every argument set it ever asked.
 */
export function stored<T>(run: (way: Way) => Promise<T>): Read<[], T>;
export function stored<In, Out, T>(
	schema: StandardSchema<In, Out>,
	run: (input: Out, way: Way) => Promise<T>,
): Read<[In], T>;
export function stored<I, T>(
	schema: 'unchecked',
	run: (input: I, way: Way) => Promise<T>,
): Read<[I], T>;
export function stored(
	...declared:
		| [(way: Way) => Promise<unknown>]
		| [
				StandardSchema<unknown, unknown> | 'unchecked',
				(input: unknown, way: Way) => Promise<unknown>,
		  ]
): Read<unknown[], unknown> {
	const instances = new Map<string, Query<unknown>>();
	const forget = (key: string, instance: Query<unknown>): void => {
		if (
			!instance.watched &&
			instance.entry === null &&
			!instance.loading &&
			instances.get(key) === instance
		)
			instances.delete(key);
	};
	store.listen(({ gone }) => {
		for (const [key, instance] of instances)
			if (instance.entry === gone && !instance.watched) instances.delete(key);
	});
	const [schema, run] =
		declared.length === 1
			? (['unchecked', (_: unknown, way: Way) => declared[0](way)] as const)
			: declared;
	return (...args: unknown[]) =>
		untrack(() => {
			const key = readKey(args);
			const held = instances.get(key);
			if (held) {
				held.touch();
				return held;
			}
			const instance = made(
				() => new Query(async (way) => run(await validated(schema, args[0]), way)),
			);
			// A read that never answered from the store (a failure, or one abandoned) is not kept once no view watches it: when its last view
			// stops watching, or, where none ever did, as soon as it fails (after the microtask in which a view that made
			// it would subscribe).
			instance.onUnwatched = () => queueMicrotask(() => forget(key, instance));
			instance.onUnanswered = () => queueMicrotask(() => forget(key, instance));
			instances.set(key, instance);
			return instance;
		});
}

/** One live cursor: the latest value a generator yielded, read through `.current` (undefined until
 *  the first value), `.connected` and `.error` (set when the generator throws, `error(403, …)`
 *  included). It is deliberately not a promise: a template `await` of a cursor that may not answer
 *  for seconds holds the page's first render batch open until it does, and on Svelte 5.57.3 with
 *  `experimental.async` a state write made in that batch reads as its previous value in a concurrent
 *  batch: bits-ui's sidebar collapsibles, constructed open, render `hidden` (measured 2026-11-11 on a
 *  hard load of `/admin/events`, pinned by `e2e/admin/control-events.spec.ts`). */
class LiveQuery<T> {
	current = $state.raw<T | undefined>(undefined);
	connected = $state(false);
	error = $state.raw<unknown>(undefined);

	constructor(open: () => AsyncGenerator<T>) {
		void this.#pump(open);
	}

	async #pump(open: () => AsyncGenerator<T>): Promise<void> {
		try {
			for await (const value of open()) {
				this.current = value;
				this.connected = true;
			}
		} catch (err) {
			this.error = err;
		} finally {
			this.connected = false;
		}
	}
}

/** Declare a live cursor: a generator the browser runs once per argument set and reads from. */
query.live = function live<A extends unknown[], T>(
	open: (...args: A) => AsyncGenerator<T>,
): (...args: A) => LiveQuery<T> {
	// Unbounded for the reason `query`'s map is; every live read declared today takes no argument,
	// so each holds one instance.
	const instances = new Map<string, LiveQuery<T>>();
	return (...args: A) =>
		untrack(() => {
			const key = keyOf(args);
			let instance = instances.get(key);
			if (!instance) {
				instance = made(() => new LiveQuery(() => open(...args)));
				instances.set(key, instance);
			}
			return instance;
		});
};
