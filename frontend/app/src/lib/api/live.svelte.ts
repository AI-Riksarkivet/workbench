/**
 * A project's live changes, as the annotator tells them (`GET /projects/<id>/live`, ADR 0040): what another person did in
 * the project, said as it happens to the pages that have it open.
 *
 * The door answers server-sent events, read here with `fetch` rather than `EventSource`: the request then carries this
 * tab's token and its DPoP proof in its headers as every other call does (`authorizedFetch`), and nothing of the session
 * rides a URL or a cookie. An event names what changed (a kind, an item, a draft's revision; of an item's record the
 * state it is in and who holds it) and never a label or a text: a page told of a change that concerns what it shows reads
 * that item again, under its door's rule (`#lib/projects/live-list.ts`).
 *
 * ONE STREAM PER PROJECT AND TAB, shared by whichever pages listen (`projectLive`): it opens with the first listener
 * and closes a moment after the last, so going from a project to one of its items keeps it.
 *
 * WHEN IT STOPS. The annotator ends a stream on purpose every few minutes and says so a few seconds ahead (`renew`):
 * the next one is opened while this one still tells everything, and takes over once it is open, so nothing is missed
 * between the two and nothing is read again. A stream that ends any other way (its token ended, the replica stopped,
 * the connection broke) is tried again at once; when that attempt fails the feed is `lost`, the status bar says so
 * (`#lib/shell/live-status.svelte`) and the pages read on the reader's return to the window instead, and it is tried again with a growing wait (1 s doubling to 30 s,
 * jittered). A stream that does not open within `OPEN_MS`, or says nothing for longer than its heartbeat allows, is
 * taken as broken. Every stream that opens after a gap tells its listeners to read everything again (`resync`), since
 * changes were missed in between.
 *
 * A PROJECT THE READER MAY NOT VIEW (403 or 404, the door's one answer to a project it does not show, or a stream ended
 * `forbidden`) is `off`: its pages say, from their own reads, what the reader may not see, and no notice of a lost feed
 * is shown. It is asked again every `OFF_RETRY_MS`, quietly, so a role granted later, or a door that answered 404 for
 * another reason, brings the feed back without a reload.
 */
import * as v from 'valibot';
import { authorizedFetch } from './client.ts';
import { TaskStateSchema, type TaskState } from './projects.types.ts';
import { serviceUrl } from './services.ts';

/** One change in the project: an item's record, an item's work (now at `revision`), or which items it holds. */
export interface LiveChange {
	kind: 'task' | 'draft' | 'items';
	task?: string;
	revision?: number;
	/** Of an item's record: the state it is in now, and who holds it (absent: nobody). */
	state?: TaskState;
	assignee?: string;
	/** A save renewed the claim's lease, which now runs until `lease_expires_at`; the record is otherwise as it was. */
	renewed?: boolean;
	lease_expires_at?: string;
}

/** What a listener is told: a change, or that changes may have been missed and everything is to be read again. */
export type LiveEvent = LiveChange | { kind: 'resync' };

/** `live` while a stream is open, `connecting` while one is being opened, `lost` once an attempt failed (the pages say
 *  so), `off` while the door answers that the reader may not view the project. */
export type LiveStatus = 'connecting' | 'live' | 'lost' | 'off';

type Listener = (event: LiveEvent) => void;

/** The least time between two streams' starts: a stream that ends at once is not opened again in a loop. */
const MIN_GAP_MS = 1000;
const BACKOFF_MS = { first: 1000, most: 30_000 };
/** How long a feed with no listener stays open: a navigation between two pages of one project keeps it. */
const LINGER_MS = 500;
/** A stream is broken once it has said nothing for this many heartbeats. */
const SILENT_HEARTBEATS = 2.5;
/** How long a stream may take to say it is open before it is given up as broken. */
const OPEN_MS = 15_000;
/** How long before a project the reader may not view is asked for again. */
const OFF_RETRY_MS = 60_000;

/** How long to wait before attempt `failed` + 1: doubling, capped, and jittered by up to a fifth either way so the
 *  tabs a restart cut do not all return together. */
function backoffMs(failed: number, random: () => number = Math.random): number {
	const base = Math.min(BACKOFF_MS.most, BACKOFF_MS.first * 2 ** Math.max(0, failed - 1));
	return Math.round(base * (0.8 + 0.4 * random()));
}

/** The frames of a server-sent event stream that `text` completes, and what is left of it: each frame its `event` and
 *  its `data`, a comment line (the heartbeat) no frame at all. */
function framesOf(text: string): { frames: { event: string; data: string }[]; rest: string } {
	const parts = text.split('\n\n');
	const rest = parts.pop() ?? '';
	const frames: { event: string; data: string }[] = [];
	for (const part of parts) {
		let event = '';
		let data = '';
		for (const line of part.split('\n')) {
			if (line.startsWith('event: ')) event = line.slice(7);
			else if (line.startsWith('data: ')) data += line.slice(6);
		}
		if (event) frames.push({ event, data });
	}
	return { frames, rest };
}

function parsed(data: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(data);
		return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function changeOf(data: Record<string, unknown>): LiveChange | null {
	const { kind, task, revision, state, assignee, renewed, lease_expires_at: lease } = data;
	if (kind !== 'task' && kind !== 'draft' && kind !== 'items') return null;
	return {
		kind,
		...(typeof task === 'string' ? { task } : {}),
		...(typeof revision === 'number' ? { revision } : {}),
		...(v.is(TaskStateSchema, state) ? { state } : {}),
		...(typeof assignee === 'string' ? { assignee } : {}),
		...(renewed === true ? { renewed } : {}),
		...(typeof lease === 'string' ? { lease_expires_at: lease } : {}),
	};
}

/** How one stream ended: refused (the reader may not view the project), or any other way. */
type Ended = 'off' | 'ended';

/** One stream being read: whether it opened (`ready`), when the annotator says to open the next (`renew`, which may
 *  never settle), and how it ended. */
interface Open {
	ready: Promise<boolean>;
	renew: Promise<void>;
	ended: Promise<Ended>;
	close: () => void;
}

/** Wait `ms`, or until `stopped`; the listener on `stopped` does not outlive the wait. */
function wait(ms: number, stopped: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (stopped.aborted || ms <= 0) return resolve();
		const done = (): void => {
			clearTimeout(timer);
			stopped.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		stopped.addEventListener('abort', done);
	});
}

/**
 * Gather a burst into one call: `flush` is given what was added once nothing more has been added for `quietMs`, and at
 * the latest `mostMs` after the first of them, so a long burst is still acted on while it lasts. A bulk action tells
 * one change per item; the pages read once for all of them.
 */
export function gathered<T>(
	flush: (seen: T[]) => void,
	{ quietMs = 250, mostMs = 1000 }: { quietMs?: number; mostMs?: number } = {},
): { add: (item: T) => void; stop: () => void } {
	let seen: T[] = [];
	let quiet: ReturnType<typeof setTimeout> | null = null;
	let most: ReturnType<typeof setTimeout> | null = null;
	const clear = (): void => {
		if (quiet !== null) clearTimeout(quiet);
		if (most !== null) clearTimeout(most);
		quiet = most = null;
	};
	const fire = (): void => {
		clear();
		const all = seen;
		seen = [];
		flush(all);
	};
	return {
		add(item) {
			seen.push(item);
			if (quiet !== null) clearTimeout(quiet);
			quiet = setTimeout(fire, quietMs);
			most ??= setTimeout(fire, mostMs);
		},
		stop() {
			clear();
			seen = [];
		},
	};
}

/**
 * Run `run` when it is asked for, and then not again for about `leastMs` (read when it is next asked for), however often it is asked meanwhile: once at the
 * end of that, if it was. What a page reads whole after other people's changes, so that what it costs does not grow with
 * how busy they are. The wait differs by up to a quarter either way, so the pages one change reached do not read together
 * ever after. With `waits`, the first time waits as long too: what was shown of a change already, and is read whole for the
 * rest.
 */
export function seldom(
	run: () => void,
	{ leastMs = () => 15_000, waits = false }: { leastMs?: () => number; waits?: boolean } = {},
): { ask: () => void; stop: () => void } {
	const wait = () => leastMs() * (0.75 + 0.5 * Math.random());
	let timer: ReturnType<typeof setTimeout> | null = null;
	let ran = -Infinity;
	return {
		ask() {
			timer ??= setTimeout(
				() => {
					timer = null;
					ran = Date.now();
					run();
				},
				Math.max(0, ran + wait() - Date.now(), waits ? wait() : 0),
			);
		},
		stop() {
			if (timer !== null) clearTimeout(timer);
			timer = null;
		},
	};
}

class ProjectFeed {
	status = $state<LiveStatus>('connecting');
	readonly #url: string;
	readonly #listeners = new Set<Listener>();
	#running: AbortController | null = null;
	#linger: ReturnType<typeof setTimeout> | null = null;

	constructor(projectId: string) {
		this.#url = serviceUrl('annotator', `/projects/${encodeURIComponent(projectId)}/live`);
	}

	/** Listen to the project's changes; the stream opens with the first listener. Returns how to stop listening. */
	listen(listener: Listener): () => void {
		this.#listeners.add(listener);
		if (this.#linger !== null) {
			clearTimeout(this.#linger);
			this.#linger = null;
		}
		if (this.#running === null) {
			this.#running = new AbortController();
			void this.#run(this.#running.signal);
		}
		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size > 0 || this.#linger !== null) return;
			this.#linger = setTimeout(() => {
				this.#linger = null;
				if (this.#listeners.size > 0) return;
				this.#running?.abort();
				this.#running = null;
			}, LINGER_MS);
		};
	}

	#tell(event: LiveEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	async #run(stopped: AbortSignal): Promise<void> {
		this.status = 'connecting';
		let failed = 0;
		// Whether changes may have been missed since the pages last read: true after any gap between two streams.
		let stale = false;
		// A stream already open, taken over from the one that was told to renew: no gap lies before it.
		let next: Open | null = null;
		while (!stopped.aborted) {
			const began = Date.now();
			const current = next ?? this.#open(stopped);
			const opened = next !== null || (await current.ready);
			next = null;
			if (stopped.aborted) return current.close();
			if (opened) {
				failed = 0;
				this.status = 'live';
				if (stale) this.#tell({ kind: 'resync' });
				stale = false;
				const renewing = await Promise.race([
					current.ended.then(() => false),
					current.renew.then(() => true),
				]);
				if (renewing) {
					// Never two starts within the least gap, whatever the annotator says.
					await wait(MIN_GAP_MS - (Date.now() - began), stopped);
					const successor = this.#open(stopped);
					const took = await Promise.race([successor.ready, current.ended.then(() => false)]);
					if (took) {
						current.close();
						next = successor;
						continue;
					}
					// It did not open while this one still told everything: this one is read to its end, and what follows
					// is a gap like any other.
					successor.close();
				}
			}
			const ended = await current.ended;
			if (stopped.aborted) return;
			stale = true;
			let pause: number;
			if (ended === 'off') {
				// The pages read again and say, at their own doors, what the reader may not see.
				if (this.status !== 'off') this.#tell({ kind: 'resync' });
				this.status = 'off';
				pause = OFF_RETRY_MS;
			} else if (opened) {
				// A stream that had opened is tried again at once, and nothing is said unless that fails.
				this.status = 'connecting';
				failed = 0;
				pause = 0;
			} else {
				failed += 1;
				this.status = 'lost';
				pause = backoffMs(failed);
			}
			await wait(Math.max(MIN_GAP_MS - (Date.now() - began), pause), stopped);
		}
	}

	/** Open one stream and read it to its end, telling the listeners what it says. */
	#open(stopped: AbortSignal): Open {
		const own = new AbortController();
		let opened: (value: boolean) => void = () => {};
		let renewed: () => void = () => {};
		const ready = new Promise<boolean>((resolve) => (opened = resolve));
		const renew = new Promise<void>((resolve) => (renewed = resolve));
		const ended = this.#read(
			AbortSignal.any([stopped, own.signal]),
			own,
			() => opened(true),
			renewed,
		).finally(() => opened(false));
		return { ready, renew, ended, close: () => own.abort() };
	}

	async #read(
		signal: AbortSignal,
		own: AbortController,
		onready: () => void,
		onrenew: () => void,
	): Promise<Ended> {
		// Until it says it is open it has `OPEN_MS`; after that, a silence of a few heartbeats ends it.
		let quietMs = OPEN_MS;
		let quiet: ReturnType<typeof setTimeout> | null = setTimeout(() => own.abort(), quietMs);
		let isOpen = false;
		const heard = (): void => {
			if (!isOpen) return;
			if (quiet !== null) clearTimeout(quiet);
			quiet = setTimeout(() => own.abort(), quietMs);
		};
		try {
			const res = await authorizedFetch(this.#url, {
				headers: { accept: 'text/event-stream' },
				cache: 'no-store',
				signal,
			});
			if (res.status === 403 || res.status === 404) {
				await res.body?.cancel().catch(() => {});
				return 'off';
			}
			if (!res.ok || res.body === null) {
				await res.body?.cancel().catch(() => {});
				return 'ended';
			}
			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			let pending = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return 'ended';
				heard();
				const { frames, rest } = framesOf(pending + value);
				pending = rest;
				for (const frame of frames) {
					const data = parsed(frame.data);
					if (frame.event === 'ready') {
						const beat = data['heartbeat_seconds'];
						isOpen = true;
						quietMs =
							typeof beat === 'number' && beat > 0 ? beat * 1000 * SILENT_HEARTBEATS : OPEN_MS;
						heard();
						onready();
					} else if (frame.event === 'change') {
						const change = changeOf(data);
						if (change) this.#tell(change);
					} else if (frame.event === 'resync') {
						this.#tell({ kind: 'resync' });
					} else if (frame.event === 'renew') {
						onrenew();
					} else if (frame.event === 'end') {
						await reader.cancel().catch(() => {});
						return data['reason'] === 'forbidden' ? 'off' : 'ended';
					}
				}
			}
		} catch {
			return 'ended';
		} finally {
			if (quiet !== null) clearTimeout(quiet);
		}
	}
}

const feeds = new Map<string, ProjectFeed>();

/** The live feed of one project: the same instance for the same project, so every page that listens shares one stream. */
export function projectLive(projectId: string): ProjectFeed {
	let feed = feeds.get(projectId);
	if (!feed) {
		feed = new ProjectFeed(projectId);
		feeds.set(projectId, feed);
	}
	return feed;
}
