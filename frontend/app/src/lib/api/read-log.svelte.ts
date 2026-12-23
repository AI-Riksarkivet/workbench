/**
 * What this tab asked of the viewer and search, and what each answer said it read: collected by the one fetch seam
 * (`./client.ts`), listed by the Load times panel and the status bar. It lives in the page's memory alone: a reload
 * starts it again, a sign-out empties it, and nothing of it is stored or sent anywhere.
 *
 * At most {@link KEPT_READS} reads are kept, the oldest let go of first (never one still running). The annotator's
 * doors are not data reads and are not here, nor is what the browser fetches by itself (a picture, a sound, through its
 * signed link).
 *
 * WHERE AN ANSWER CAME FROM. The service says whether it read its tables or answered from what its pod keeps. That the
 * browser held the answer is told here: a 304 leaves the browser's copy the summary of the read that made it and adds
 * `X-Read-Unchanged`, and an answer the browser never asked about again (an atlas's chunk, whose id fixes its bytes)
 * carries the request id of the read that made it, not the one this read was sent with.
 */
import { datasetOfRead } from './reading.ts';
import { summaryOf, type ReadSummary } from './read-summary.ts';
import { serviceOf } from './services.ts';

/** How many reads a tab keeps: a page's opening makes about twenty, a large atlas's load a few hundred. */
export const KEPT_READS = 500;

export type ReadState =
	| 'running'
	| 'answered'
	/** Refused, or failed, or never answered. */
	| 'failed'
	/** Given up by the page: what it was for is no longer shown, or the person cancelled it, as its `why` then says. */
	| 'stopped';

/** `read` from its tables now; `kept` by the pod; `browser`, the copy this browser held. */
export type AnsweredFrom = 'read' | 'kept' | 'browser';

export interface LoggedRead {
	id: number;
	service: 'viewer' | 'search';
	method: string;
	/** The service's own path, and its query. */
	path: string;
	query: string;
	dataset: string | null;
	/** When it was sent, on the wall clock and on the page's own (`performance.now`). */
	at: number;
	started: number;
	state: ReadState;
	/** From its sending to its answer read to the end; null while it runs. */
	ms: number | null;
	status: number | null;
	from: AnsweredFrom;
	summary: ReadSummary | null;
	/** The bytes of the answer's body. */
	received: number | null;
	/** How many times it was sent again, no service having answered it or one having said when to come back. */
	resent: number;
	/** Why it has no answer, in the service's words where it gave any. */
	why: string | null;
}

/** One read being made, as the fetch seam tells of it. */
export interface Pending {
	/** The id the request is sent with, which its answer carries back. */
	requestId: string;
	/** The answer came: its body is still to be read. The response is handed back watched, so its end is told too. */
	answered(res: Response): Response;
	/** It is sent again, and is still the one read. */
	again(): void;
	/** No answer came. */
	failed(err: unknown): void;
}

/** The dataset whose facts a read of `/api/datasets/<id>` asks. */
function datasetItself(path: string): string | null {
	const named = /\/api\/datasets\/([^/]+)$/.exec(path)?.[1];
	return named === undefined ? null : decodeURIComponent(named);
}

/** What a read is aborted with where the person cancelled it. */
export const CANCELLED = new DOMException('Cancelled', 'AbortError');

const gaveUp = (err: unknown): boolean => err instanceof Error && err.name === 'AbortError';

/** Why no answer came, where that is more than the page giving up on it. */
function noAnswer(err: unknown): string | null {
	if (err === CANCELLED) return 'Cancelled';
	if (gaveUp(err)) return null;
	return err instanceof Error && err.name === 'TimeoutError'
		? 'No answer came in time.'
		: 'No answer came.';
}

class ReadLog {
	#reads = $state.raw<readonly LoggedRead[]>([]);
	#dropped = $state(0);
	#next = 1;

	/** The reads, oldest first. */
	get reads(): readonly LoggedRead[] {
		return this.#reads;
	}

	/** How many reads were let go of to keep the rest. */
	get dropped(): number {
		return this.#dropped;
	}

	/** Forget every read that is not running. */
	clear(): void {
		this.#reads = this.#reads.filter((read) => read.state === 'running');
		this.#dropped = 0;
	}

	#change(id: number, change: Partial<LoggedRead>): void {
		this.#reads = this.#reads.map((read) => (read.id === id ? { ...read, ...change } : read));
	}

	/** A read of `url` is being sent, or null where it is none of the viewer's or search's. */
	begin(url: string, method: string): Pending | null {
		const service = serviceOf(url);
		if (service !== 'viewer' && service !== 'search') return null;
		const parsed = new URL(url, 'http://local');
		const id = this.#next++;
		const started = performance.now();
		const read: LoggedRead = {
			id,
			service,
			method,
			path: parsed.pathname.slice(parsed.pathname.indexOf('/api/', 1)),
			query: parsed.search.slice(1),
			dataset: datasetOfRead(url) ?? datasetItself(parsed.pathname),
			at: Date.now(),
			started,
			state: 'running',
			ms: null,
			status: null,
			from: 'read',
			summary: null,
			received: null,
			resent: 0,
			why: null,
		};
		const reads = [...this.#reads, read];
		while (reads.length > KEPT_READS) {
			const oldest = reads.findIndex((held) => held.state !== 'running');
			if (oldest === -1) break;
			reads.splice(oldest, 1);
			this.#dropped++;
		}
		this.#reads = reads;

		const took = (): number => performance.now() - started;
		let resent = 0;
		const requestId = crypto.randomUUID();
		return {
			requestId,
			again: () => this.#change(id, { resent: ++resent }),
			answered: (res) => {
				if (!res.ok) {
					this.#change(id, { state: 'failed', status: res.status, ms: took() });
					void res
						.clone()
						.json()
						.then((body: unknown) => {
							if (typeof body === 'object' && body !== null && 'detail' in body)
								this.#change(id, { why: String(body.detail) });
						})
						.catch(() => {});
					return res;
				}
				const summary = summaryOf(res.headers);
				const sentAs = res.headers.get('x-request-id');
				const browser =
					res.headers.has('x-read-unchanged') || (sentAs !== null && sentAs !== requestId);
				this.#change(id, {
					state: 'answered',
					status: res.status,
					ms: took(),
					summary,
					from: browser ? 'browser' : summary?.kept ? 'kept' : 'read',
				});
				return watched(res, (received) => this.#change(id, { ms: took(), received }));
			},
			failed: (err) =>
				this.#change(id, {
					state: gaveUp(err) ? 'stopped' : 'failed',
					ms: took(),
					why: noAnswer(err),
				}),
		};
	}
}

/** `res`, telling `ended` how many bytes its body held once whoever asked has read it whole. */
function watched(res: Response, ended: (received: number) => void): Response {
	const bytes = res.arrayBuffer.bind(res);
	const text = res.text.bind(res);
	const read = async (): Promise<ArrayBuffer> => {
		const body = await bytes();
		ended(body.byteLength);
		return body;
	};
	return Object.assign(res, {
		arrayBuffer: read,
		text: async () => {
			const body = await text();
			ended(new Blob([body]).size);
			return body;
		},
		json: async (): Promise<unknown> => JSON.parse(new TextDecoder().decode(await read())),
	});
}

export const readLog = new ReadLog();
