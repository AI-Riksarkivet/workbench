// #lib/api/client — the browser's one transport to the workbench's services.
//
// The app is a single-page app with no backend of its own: every call leaves the browser for this
// origin's `/api/*`, which the platform's Gateway routes to the service that owns the prefix
// (`/config.json`'s `services`). Each service verifies the caller on every request, so nothing in between
// holds a credential.
//
// WHERE THE PROVIDER BINDS THE TOKEN TO THIS TAB'S KEY (DPoP, RFC 9449), every request carries
// `Authorization: DPoP <token>` and a `DPoP` proof signed for exactly that request: its method (`htm`) and
// its URL without query or fragment (`htu`, § 4.2; the services compare it so,
// `workbench.governed.dpop`). One proof per request, never reused: each carries a fresh `jti`, which a
// service remembers against a replay. Where it binds none (`auth.svelte.ts` reads which from its
// discovery), the token goes as `Authorization: Bearer <token>`, alone.
// oidc-client-ts signs `htu` exactly as it is given (3.5.0's `generateDPoPProof` puts the url argument in
// the claim unchanged), so the query and fragment are stripped HERE, before the signer sees the URL.
//
// The proof comes from a SIGNER the app installs once (`setSigner`, from `auth.svelte.ts`), so this
// module holds no token and no key, and stays testable without a browser.
import { GATEWAY_WAITS_MS, gatewayAnswered } from './gateway-waits.ts';
import * as v from 'valibot';
import { store, type Entry } from '@workbench/arrow/store';
import type { WriteKey } from '../write-key.svelte.ts';
import { timedOut } from '../failure.ts';
import { readLog } from './read-log.svelte.ts';
import { versionGone } from './version-gone.svelte.ts';

/** How long a read is waited for: past the 15 s a service gives one of its own (`workbench.lancekit.scans.FILTER_SECONDS`,
 *  16 s with a search's opens, `workbench.lancekit.timed_reads.READ_SECONDS`,
 *  `viewer.services.derived_views.DEADLINE_SECONDS`), so its answer, or why it stopped, reaches the page and is not begun
 *  again; and no longer, so that a hung service does not stack reads. */
const FETCH_TIMEOUT_MS = 20_000;

/** A read that carries a file (an image to search by) uploads it and runs its encoder
 *  first, which the first call after a service restart loads: given longer than a plain read. */
const UPLOAD_TIMEOUT_MS = 30_000;

/** A write's timeout: a write given up on may land anyway, so it is waited for, and a page tells the
 *  person only that it is not confirmed when no answer came. */
const WRITE_TIMEOUT_MS = 120_000;

/** What a request is sent with: the token, and the proof signed for it when the token is bound to a key. */
export interface Credentials {
	token: string;
	proof: string | null;
}

/** A session that has ended and could not be renewed: the request goes without credentials, and is reported to the
 *  watcher as the session refused, whatever the service answers. */
export const ENDED = 'ended' as const;

/** Signs one request: `htu` is already stripped of query and fragment. Null when nobody is signed in
 *  (or the stack signs nobody in): the request then goes without credentials. */
export type Signer = (htu: string, method: string) => Promise<Credentials | typeof ENDED | null>;

let signer: Signer = async () => null;

/** Install the source of credentials (the app's in-memory OIDC session, and its DPoP key where it has one). */
export function setSigner(next: Signer): void {
	signer = next;
}

/** Told the status of every answer to a request that carried this tab's credentials, the `htu` it was signed for, and
 *  whether the answer challenged the credential (`WWW-Authenticate`, RFC 6750 § 3, RFC 9449 § 7.1): how the app learns,
 *  whichever service answered, that the session it presents is refused (`#lib/reauth.svelte.ts`). A service's own door
 *  challenges what it refuses; a 401 it only relays (a lakehouse refusing the person's read) carries no challenge and
 *  says nothing about the session. A request sent with no credentials is never reported. */
export type CredentialWatcher = (status: number, htu: string, challenged: boolean) => void;

let watcher: CredentialWatcher = () => {};

export function setCredentialWatcher(next: CredentialWatcher): void {
	watcher = next;
}

function origin(): string | null {
	return typeof location === 'undefined' ? null : location.origin;
}

/** The `htu` a request to `url` is signed for: absolute on this origin, with no query or fragment
 *  (RFC 9449 § 4.2). Null for a URL on another origin, which is never handed a credential. */
export function htuOf(url: string, here: string | null = origin()): string | null {
	if (here === null) return null;
	let parsed: URL;
	try {
		parsed = new URL(url, here);
	} catch {
		return null;
	}
	if (parsed.origin !== new URL(here).origin) return null;
	parsed.search = '';
	parsed.hash = '';
	return parsed.href;
}

/** How long credentials signed ahead are used: well inside the window a service takes a proof's `iat` in (60 s by
 *  default, `WORKBENCH_DPOP_WINDOW_SECONDS`). */
const PREPARED_MS = 30_000;

/** Credentials signed ahead for one request, used once (a proof is taken once) by a `keepalive` request to the same
 *  `htu` and method while fresh (`prepareCredentials`). */
let prepared: { htu: string; method: string; credentials: Credentials | null; at: number } | null =
	null;

/**
 * Sign, now, the credentials of one request a closing page will send to `url`: a page's last request is sent from its
 * `pagehide`, after which the browser runs no more of its work, so the request must leave in that same task, and a DPoP
 * proof is signed by WebCrypto, which answers later. A `keepalive` request to `url` takes them (once) instead of signing,
 * and so leaves at once. Signed again when the ones held are older than half their use.
 */
export async function prepareCredentials(url: string, method = 'POST'): Promise<void> {
	const htu = htuOf(url);
	if (htu === null) return;
	if (
		prepared?.htu === htu &&
		prepared.method === method &&
		Date.now() - prepared.at < PREPARED_MS / 2
	)
		return;
	const credentials = await signer(htu, method);
	if (credentials === ENDED) return;
	prepared = { htu, method, credentials, at: Date.now() };
}

/** Whether fresh credentials signed ahead for a request to `url` with `method` are held. */
export function preparedFor(url: string, method = 'POST'): boolean {
	const htu = htuOf(url);
	return (
		htu !== null &&
		prepared?.htu === htu &&
		prepared.method === method &&
		Date.now() - prepared.at < PREPARED_MS
	);
}

/** The credentials signed ahead for `htu` and `method`, taken, or undefined when none fresh are held. */
function takePrepared(htu: string, method: string): Credentials | null | undefined {
	const held = prepared;
	if (held === null || held.htu !== htu || held.method !== method) return undefined;
	prepared = null;
	return Date.now() - held.at < PREPARED_MS ? held.credentials : undefined;
}

/** `fetch` with this tab's credentials, a DPoP proof signed for this one request where the token is bound, and only
 *  to this origin. A `keepalive` request with credentials signed ahead (`prepareCredentials`) calls `fetch` before this
 *  function first waits, so it leaves in the task that sent it. */
export async function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	const method = (init.method ?? 'GET').toUpperCase();
	const htu = htuOf(input);
	let signed = false;
	let ended = false;
	if (htu !== null && !headers.has('authorization')) {
		const ready = init.keepalive === true ? takePrepared(htu, method) : undefined;
		const credentials = ready !== undefined ? ready : await signer(htu, method);
		if (credentials === ENDED) ended = true;
		else if (credentials?.proof) {
			headers.set('authorization', `DPoP ${credentials.token}`);
			headers.set('dpop', credentials.proof);
		} else if (credentials) {
			headers.set('authorization', `Bearer ${credentials.token}`);
		}
		signed = credentials !== null && !ended;
	}
	// A session that ended is reported before the request goes, so the person is asked even if the answer never comes.
	if (ended && htu !== null) watcher(401, htu, true);
	const res = await fetch(input, { ...init, method, headers });
	if (signed && htu !== null) watcher(res.status, htu, res.headers.has('www-authenticate'));
	// A version the page reads at that cleanup removed: the status bar offers its Refresh (`./version-gone.svelte.ts`).
	if (res.status === 410) void versionGone.report(input, res.clone());
	return res;
}

// AbortSignal.timeout needs Safari 16+/Chrome 103+; vite transpiles syntax, not APIs.
function timeoutSignal(ms: number = FETCH_TIMEOUT_MS): AbortSignal {
	if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), ms);
	return controller.signal;
}

/** How many times a read is sent again, and how long it waits for that in all: after a 503 that says when to come back,
 *  and after a GET that no service answered (`GATEWAY_WAITS_MS`).
 *  A service answers so while it cannot yet judge the session's token (`workbench.governed.oidc`: its issuer's key
 *  set is being read, or is read again within its pace, at most 30 s away), never to say the session is refused; so a
 *  read right after the person signed in again at a restarted issuer finds the new key by itself rather than failing.
 *  A service's 503 without `Retry-After`, or one asking for longer than is left, is the read's answer. Reads alone: a
 *  write goes once (`writeJSON`). */
const READ_RETRIES = 3;
const READ_RETRY_BUDGET_MS = 30_000;

/** The wait a 503 asks for (`Retry-After` in seconds, RFC 9110 § 10.2.3), or null for any other answer. */
function retryAfterMs(res: Response): number | null {
	if (res.status !== 503) return null;
	const raw = res.headers.get('retry-after')?.trim() ?? '';
	return /^\d+$/.test(raw) ? Number(raw) * 1000 : null;
}

function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/** A read through {@link authorizedFetch}, each send given its own `signal()`, sent again as {@link READ_RETRIES} says.
 *  Which reads are: a GET, which reads and changes nothing (RFC 9110 § 9.2.1), and a POST its caller says is as
 *  `repeatable` (a batch of links to sign, rows named in the body); any other POST goes once. A read given up on after
 *  its timeout is not sent again: the service has it and is slow, and the reader has waited that long already.
 *  A read of the viewer or search is told to the tab's list of them (`./read-log.svelte.ts`), once however often it was
 *  sent, and is sent with an id of its own, by which its answer is told from a copy the browser held. */
async function readFetch(
	input: string,
	init: RequestInit,
	signal: () => AbortSignal,
	repeatable = false,
): Promise<Response> {
	const asks = repeatable || (init.method ?? 'GET').toUpperCase() === 'GET';
	const logged = readLog.begin(input, (init.method ?? 'GET').toUpperCase());
	const headers = new Headers(init.headers);
	if (logged !== null) headers.set('x-request-id', logged.requestId);
	try {
		let waited = 0;
		for (let attempt = 0; ; attempt++) {
			let res: Response | null = null;
			let wait: number | null = asks ? (GATEWAY_WAITS_MS[attempt] ?? null) : null;
			const spent = (): boolean =>
				wait === null || attempt >= READ_RETRIES || waited + wait > READ_RETRY_BUDGET_MS;
			try {
				res = await authorizedFetch(input, { ...init, headers, signal: signal() });
			} catch (err) {
				// A dropped connection is a TypeError; a read given up on (its timeout, its caller) is not.
				if (!(err instanceof TypeError) || init.signal?.aborted || spent()) throw err;
			}
			if (res !== null) {
				wait = retryAfterMs(res) ?? (gatewayAnswered(res) ? wait : null);
				if (spent()) return logged?.answered(res) ?? res;
				await res.body?.cancel().catch(() => {});
			}
			await pause(wait ?? 0, init.signal);
			waited += wait ?? 0;
			logged?.again();
		}
	} catch (err) {
		logged?.failed(err);
		throw err;
	}
}

/** {@link authorizedFetch} given up after a read's timeout: the fetch the explorer's client calls
 *  through (`@workbench/explorer-api`'s transport), so none of its reads can hang a panel. A request
 *  with a body is a read that uploads, given {@link UPLOAD_TIMEOUT_MS}. */
export function timedFetch(input: string, init: RequestInit = {}): Promise<Response> {
	const uploads = init.body !== undefined && init.body !== null;
	const wait = uploads ? UPLOAD_TIMEOUT_MS : FETCH_TIMEOUT_MS;
	return readFetch(input, init, () => sendSignal(wait, init.signal));
}

/** A fetch outcome that keeps the HTTP status — `status: 0` is UNREACHABLE (no answer came), `n` is an
 *  answer with the service's `detail`, and `502` is contract drift (a body that fails its schema). `sessionRefused` is
 *  a 401 that challenged the credential (`WWW-Authenticate`): the session refused, which the shell's one prompt answers
 *  (`#lib/reauth.svelte.ts`), never a 401 a service only relays. */
export type ApiResult<T> =
	| { ok: true; data: T }
	| {
			ok: false;
			status: number;
			detail: string;
			type?: string;
			/** The problem's extension members (RFC 9457 § 3.2), where it carries any: what a refusal names beside its
			 *  detail (the answer a descriptor's door refused, `choice`). */
			extensions?: Record<string, unknown>;
			sessionRefused?: true;
	  };

/** Lift `detail` out of an error body (FastAPI's `{detail}` and problem+json's `detail` alike). */
function detailFrom(body: unknown, fallback: string): string {
	if (body !== null && typeof body === 'object' && 'detail' in body)
		return typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
	return fallback;
}

/** The problem's own name (RFC 9457 `type`, the fragment of an `about:blank#<name>`), which says what failed where the
 *  detail says it in the words of one item. */
function problemType(body: unknown): string | undefined {
	if (body === null || typeof body !== 'object' || !('type' in body)) return undefined;
	return typeof body.type === 'string' ? body.type.slice(body.type.indexOf('#') + 1) : undefined;
}

/** The members of a problem body beside the standard ones (RFC 9457 § 3.2), or none. */
function extensionsOf(body: unknown): Record<string, unknown> | undefined {
	if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
	const standard = new Set(['type', 'title', 'status', 'detail', 'instance']);
	const extra = Object.entries(body).filter(([key]) => !standard.has(key));
	return extra.length > 0 ? Object.fromEntries(extra) : undefined;
}

async function failure(res: Response, upstream: string): Promise<ApiResult<never>> {
	const body: unknown = await res.json().catch(() => ({}));
	const detail = detailFrom(body, `${upstream} answered ${res.status}`);
	const type = problemType(body);
	const extensions = extensionsOf(body);
	const refused = {
		ok: false as const,
		status: res.status,
		detail,
		...(type ? { type } : {}),
		...(extensions ? { extensions } : {}),
	};
	return res.status === 401 && res.headers.has('www-authenticate')
		? { ...refused, sessionRefused: true }
		: refused;
}

/** What a read is sent with, and how long it is waited for: {@link FETCH_TIMEOUT_MS} unless the read names its own, as
 *  one the service builds for longer does (a waveform, decoded within the viewer's own 120 s deadline). `repeatable`: a
 *  POST that changes nothing, sent again as a GET is when no service answered it (`GATEWAY_WAITS_MS`). */
export type ReadInit = RequestInit & { timeoutMs?: number; repeatable?: boolean };

/** The signal one send of a read is given up by: its timeout, and the reader's own `signal` where the read has one. */
const sendSignal = (timeoutMs?: number, given?: AbortSignal | null): AbortSignal =>
	given ? AbortSignal.any([timeoutSignal(timeoutMs), given]) : timeoutSignal(timeoutMs);

/** Why a request got no answer, or not the whole of one: a service that is slow was reached, and is not said to be gone. */
export function noAnswer(upstream: string, err: unknown): string {
	return timedOut(err)
		? `${upstream} did not answer in time`
		: `${upstream} is unreachable (${String(err)})`;
}

/** A read of JSON, given up after its timeout or by a `signal` in `init`, parsed against `schema`. Never throws. */
export async function readJSON<T>(
	url: string,
	schema: v.GenericSchema<unknown, T>,
	upstream: string,
	init: ReadInit = {},
	onResponse?: (res: Response) => void,
): Promise<ApiResult<T>> {
	const { timeoutMs, repeatable, ...request } = init;
	let res: Response;
	try {
		res = await readFetch(url, request, () => sendSignal(timeoutMs, request.signal), repeatable);
	} catch (err) {
		return { ok: false, status: 0, detail: noAnswer(upstream, err) };
	}
	if (!res.ok) return failure(res, upstream);
	onResponse?.(res);
	let body: unknown;
	try {
		body = await res.json();
	} catch (err) {
		if (!(err instanceof SyntaxError))
			return { ok: false, status: 0, detail: noAnswer(upstream, err) };
		return {
			ok: false,
			status: 502,
			detail: `${upstream} answered a non-JSON body: ${String(err)}`,
		};
	}
	const read = v.safeParse(schema, body);
	return read.success
		? { ok: true, data: read.output }
		: { ok: false, status: 502, detail: `${upstream} contract drift: ${v.summarize(read.issues)}` };
}

/** {@link readJSON} with the answer's `Date` (RFC 9110 § 6.6.1): the server's clock when it answered,
 *  which an absolute time in the body is read against. */
export async function readJSONDated<T>(
	url: string,
	schema: v.GenericSchema<unknown, T>,
	upstream: string,
	init: ReadInit = {},
): Promise<ApiResult<{ body: T; date: string | null }>> {
	let date: string | null = null;
	const result = await readJSON(url, schema, upstream, init, (res) => {
		date = res.headers.get('date');
	});
	return result.ok ? { ok: true, data: { body: result.data, date } } : result;
}

/** The binary sibling of {@link readJSON}: the response's bytes (an Arrow IPC stream), its ETag, and its
 *  headers for a door that answers more beside the body (the annotations' version). A `signal` in `init` gives the read
 *  up beside its timeout, which `timeoutMs` names for a read the service builds for longer. */
export async function readBytes(
	url: string,
	upstream: string,
	init: ReadInit = {},
): Promise<ApiResult<{ bytes: Uint8Array; etag: string | null; headers: Headers }>> {
	let res: Response;
	const { timeoutMs, repeatable, ...request } = init;
	try {
		res = await readFetch(url, request, () => sendSignal(timeoutMs, request.signal), repeatable);
	} catch (err) {
		return { ok: false, status: 0, detail: noAnswer(upstream, err) };
	}
	if (!res.ok) return failure(res, upstream);
	let body: ArrayBuffer;
	try {
		body = await res.arrayBuffer();
	} catch (err) {
		return { ok: false, status: 0, detail: noAnswer(upstream, err) };
	}
	return {
		ok: true,
		data: {
			bytes: new Uint8Array(body),
			etag: res.headers.get('etag'),
			headers: res.headers,
		},
	};
}

/** A data answer {@link readBytes} read, as an entry of the page's store (`docs/design/data-path.md` §7): addressed by
 *  `address` (the URL, and a POST's body), versioned by its `ETag`, so an unchanged answer is the entry already held. */
export function answerEntry(
	kind: string,
	address: string,
	answer: { bytes: Uint8Array; etag: string | null },
): Entry {
	return store.admit(kind, address, answer.etag, answer.bytes);
}

/** How a write goes: its method (POST unless named), the key that makes a resend converge, and a signal that gives it up
 *  (the person stopped it, or left the page). */
interface WriteOptions {
	method?: string;
	key?: WriteKey;
	signal?: AbortSignal;
	/** Let the request outlive the page that sent it (a save as the page closes), where its body is within what the
	 *  browser carries so (64 KiB in all); a larger one is sent as any other. */
	keepalive?: boolean;
}

/** The most body a browser carries in a request that outlives its page (the Fetch standard's keepalive quota). */
const KEEPALIVE_BYTES = 64 * 1024;

/** A write of JSON, waited for up to {@link WRITE_TIMEOUT_MS}. `key` makes a resend converge: the write
 *  goes with `Idempotency-Key`, the same one while an unsettled write of the same body is retried
 *  (`WriteKey`), so the service applies it once. A write with no answer is `status: 0`, whose detail says
 *  it is not confirmed: it may have landed. */
export async function writeJSON<T>(
	url: string,
	body: unknown,
	schema: v.GenericSchema<unknown, T>,
	upstream: string,
	options: WriteOptions = {},
): Promise<ApiResult<T>> {
	const text = JSON.stringify(body);
	const result = await sendWrite({ url, text, upstream }, schema, {
		method: options.method ?? 'POST',
		idempotencyKey: options.key?.take(text),
		signal: options.signal,
		keepalive: options.keepalive === true && new Blob([text]).size < KEEPALIVE_BYTES,
	});
	options.key?.settle(result);
	return result;
}

/** A write that sends no body and is answered with none (a DELETE answered 204), waited for as {@link writeJSON}
 *  waits. A write with no answer is `status: 0`, not confirmed. */
export async function writeNoContent(
	url: string,
	upstream: string,
	options: Pick<WriteOptions, 'method' | 'signal'> = {},
): Promise<ApiResult<null>> {
	let res: Response;
	try {
		res = await authorizedFetch(url, {
			method: options.method ?? 'DELETE',
			signal: options.signal
				? AbortSignal.any([timeoutSignal(WRITE_TIMEOUT_MS), options.signal])
				: timeoutSignal(WRITE_TIMEOUT_MS),
		});
	} catch (err) {
		return {
			ok: false,
			status: 0,
			detail: `Not confirmed: ${upstream} gave no answer (${String(err)}), so the write may have landed`,
		};
	}
	if (!res.ok) return failure(res, upstream);
	await res.body?.cancel().catch(() => {});
	return { ok: true, data: null };
}

async function sendWrite<T>(
	{ url, text, upstream }: { url: string; text: string; upstream: string },
	schema: v.GenericSchema<unknown, T>,
	{
		method,
		idempotencyKey,
		signal,
		keepalive,
	}: {
		method: string;
		idempotencyKey: string | undefined;
		signal: AbortSignal | undefined;
		keepalive: boolean;
	},
): Promise<ApiResult<T>> {
	let res: Response;
	try {
		res = await authorizedFetch(url, {
			method,
			headers: {
				'content-type': 'application/json',
				...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
			},
			body: text,
			keepalive,
			signal: signal
				? AbortSignal.any([timeoutSignal(WRITE_TIMEOUT_MS), signal])
				: timeoutSignal(WRITE_TIMEOUT_MS),
		});
	} catch (err) {
		return {
			ok: false,
			status: 0,
			detail: `Not confirmed: ${upstream} gave no answer (${String(err)}), so the write may have landed`,
		};
	}
	if (!res.ok) return failure(res, upstream);
	let payload: unknown;
	try {
		payload = await res.json();
	} catch (err) {
		return {
			ok: false,
			status: 502,
			detail: `${upstream} answered a non-JSON body: ${String(err)}`,
		};
	}
	const read = v.safeParse(schema, payload);
	return read.success
		? { ok: true, data: read.output }
		: { ok: false, status: 502, detail: `${upstream} contract drift: ${v.summarize(read.issues)}` };
}
