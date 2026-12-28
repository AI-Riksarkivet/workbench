import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { User, UserManager, WebStorageStateStore, InMemoryWebStorage } from 'oidc-client-ts';
import { MemoryDPoPStore, sessionSigner } from '../auth.svelte.ts';
import {
	authorizedFetch,
	htuOf,
	readBytes,
	readJSON,
	setSigner,
	timedFetch,
	writeJSON,
	type ReadInit,
} from './client.ts';
import { WriteKey } from '../write-key.svelte.ts';
import * as v from 'valibot';

// The one fetch seam, signed by the real oidc-client-ts 3.5.0 with its own DPoP key: what goes on the
// wire for each request.

const ORIGIN = 'https://workbench.example';

const claimsOf = (jwt: string): Record<string, unknown> =>
	JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));

/** The requests the seam sent, with their headers. */
let sent: { url: string; method: string; headers: Headers }[] = [];

beforeEach(() => {
	sent = [];
	// oidc-client-ts reaches the Web Crypto API through `window.crypto`.
	vi.stubGlobal('window', globalThis);
	vi.stubGlobal('location', new URL(`${ORIGIN}/datasets`));
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit) => {
			sent.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) });
			return Response.json({ ok: true });
		}),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	setSigner(async () => null);
});

/** A signed-in tab: the library's key in an in-memory store, and a user holding a bound token. `generationOf` is the
 *  tab's session generation (`auth.svelte.ts`), which a drop of its tokens bumps. */
async function signedIn(
	generationOf: () => number = () => 0,
): Promise<{ store: MemoryDPoPStore; oidc: UserManager }> {
	const store = new MemoryDPoPStore();
	const oidc = new UserManager({
		authority: `${ORIGIN}/oidc`,
		client_id: 'workbench-app',
		redirect_uri: `${ORIGIN}/auth/callback`,
		userStore: new WebStorageStateStore({ store: new InMemoryWebStorage() }),
		stateStore: new WebStorageStateStore({ store: new InMemoryWebStorage() }),
		dpop: { store },
	});
	await oidc.generateDPoPJkt({ store });
	const user = new User({
		access_token: 'the-bound-token',
		token_type: 'DPoP',
		profile: { sub: 'ada', iss: `${ORIGIN}/oidc`, aud: 'workbench-app', exp: 0, iat: 0 },
		expires_at: Math.floor(Date.now() / 1000) + 600,
	});
	setSigner(
		sessionSigner(
			oidc,
			() => user,
			async () => null,
			generationOf,
		),
	);
	return { store, oidc };
}

describe('the DPoP fetch seam', () => {
	it('signs htu as this origin and path, with no query or fragment, and htm as the method', async () => {
		await signedIn();

		await authorizedFetch('/api/search/api/search?dataset=acme%24letters&q=harbour#top');
		await authorizedFetch('/api/viewer/api/signed-media', { method: 'post', body: '{}' });

		const [search, sign] = sent;
		expect(search?.headers.get('authorization')).toBe('DPoP the-bound-token');
		expect(claimsOf(search?.headers.get('dpop') ?? '')).toMatchObject({
			htm: 'GET',
			htu: `${ORIGIN}/api/search/api/search`,
		});
		expect(claimsOf(sign?.headers.get('dpop') ?? '')).toMatchObject({
			htm: 'POST',
			htu: `${ORIGIN}/api/viewer/api/signed-media`,
		});
	});

	it('signs one fresh proof per request, bound to the token by ath', async () => {
		await signedIn();

		await authorizedFetch('/api/viewer/api/datasets');
		await authorizedFetch('/api/viewer/api/datasets');

		const [first, second] = sent.map((req) => claimsOf(req.headers.get('dpop') ?? ''));
		expect(first?.jti).not.toBe(second?.jti);
		const ath = Buffer.from(
			await crypto.subtle.digest('SHA-256', new TextEncoder().encode('the-bound-token')),
		).toString('base64url');
		expect(first?.ath).toBe(ath);
	});

	it('keeps the key in memory, its private half not extractable', async () => {
		const { store } = await signedIn();

		const [key] = await store.getAllKeys();
		const held = await store.get(key ?? '');
		expect(held.keys.privateKey.extractable).toBe(false);
		await expect(crypto.subtle.exportKey('jwk', held.keys.privateKey)).rejects.toThrow();
	});

	it('signs nothing when the tab drops its tokens while the proof is being made', async () => {
		let generation = 0;
		const { oidc } = await signedIn(() => generation);
		const prove = oidc.dpopProof.bind(oidc);
		oidc.dpopProof = async (...args) => {
			const proof = await prove(...args);
			// A sign-out (here or in another tab) lands while the proof was awaited.
			generation++;
			return proof;
		};

		await authorizedFetch('/api/viewer/api/datasets');

		expect([sent[0]?.headers.has('authorization'), sent[0]?.headers.has('dpop')]).toEqual([
			false,
			false,
		]);
	});

	it('hands no credential to another origin', async () => {
		await signedIn();

		await authorizedFetch('https://elsewhere.example/api/viewer/api/datasets');

		expect(sent[0]?.headers.has('authorization')).toBe(false);
		expect(sent[0]?.headers.has('dpop')).toBe(false);
		expect(htuOf('//elsewhere.example/x', ORIGIN)).toBeNull();
	});
});

describe('a write', () => {
	it('that got no answer is not confirmed, and its retry keeps the Idempotency-Key', async () => {
		const key = new WriteKey();
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) => {
				sent.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) });
				throw new TypeError('network error');
			}),
		);

		const first = await writeJSON('/api/annotator/x', { a: 1 }, v.unknown(), 'the annotator', {
			key,
		});
		await writeJSON('/api/annotator/x', { a: 1 }, v.unknown(), 'the annotator', { key });

		expect(first).toMatchObject({ ok: false, status: 0 });
		expect(first.ok ? '' : first.detail).toMatch(/^Not confirmed/);
		const [one, two] = sent.map((req) => req.headers.get('idempotency-key'));
		expect(one).toBeTruthy();
		expect(two).toBe(one);
	});
});

describe('a read that got no answer', () => {
	it.each([
		{
			name: 'before its time was up says the service was slow',
			send: (init: RequestInit) =>
				new Promise<Response>((_, reject) => {
					init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				}),
			detail: 'the viewer did not answer in time',
		},
		{
			name: 'because nothing listens says the service is unreachable',
			send: () => Promise.reject(new Error('Failed to fetch')),
			detail: 'the viewer is unreachable (Error: Failed to fetch)',
		},
		{
			name: 'in full before its time was up says the service was slow',
			send: async (init: RequestInit) =>
				new Response(
					new ReadableStream({
						start: (body) =>
							init.signal?.addEventListener('abort', () => body.error(init.signal?.reason)),
					}),
				),
			detail: 'the viewer did not answer in time',
		},
	])('$name', async ({ send, detail }) => {
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init: RequestInit) => send(init)),
		);

		const url = `${ORIGIN}/api/viewer/rows`;
		const read = await Promise.all([
			readJSON(url, v.unknown(), 'the viewer', { timeoutMs: 1 }),
			readBytes(url, 'the viewer', { timeoutMs: 1 }),
		]);

		expect(read).toEqual(Array(2).fill({ ok: false, status: 0, detail }));
	});
});

describe('a read', () => {
	/** A service that answers after `ms`, or not at all once the read gives up. */
	function answeringAfter(ms: number): void {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise<Response>((resolve, reject) => {
						const answer = setTimeout(() => resolve(Response.json({ built: true })), ms);
						init.signal?.addEventListener('abort', () => {
							clearTimeout(answer);
							reject(new DOMException('given up', 'AbortError'));
						});
					}),
			),
		);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		// The fallback path, whose timer the fake clock drives; AbortSignal.timeout runs on the real one.
		vi.stubGlobal('AbortSignal', { ...AbortSignal, timeout: undefined });
	});

	afterEach(() => vi.useRealTimers());

	it.each([
		{ name: 'is given up after 20 s by default', timeoutMs: undefined, ok: false },
		{ name: 'that names a longer wait is answered past 20 s', timeoutMs: 125_000, ok: true },
	])('$name', async ({ timeoutMs, ok }) => {
		answeringAfter(21_000);

		const read = readJSON(
			`${ORIGIN}/api/viewer/peaks`,
			v.object({ built: v.boolean() }),
			'the viewer',
			{
				timeoutMs,
			},
		);
		await vi.advanceTimersByTimeAsync(21_000);

		expect((await read).ok).toBe(ok);
	});

	it.each([
		{ name: 'is waited for as long as a service may take', ms: 16_000, met: 200 },
		{ name: 'is given up after 20 s', ms: 21_000, met: 'given up' },
		{
			name: 'that its caller can end too is given up as soon',
			ms: 21_000,
			init: { signal: new AbortController().signal },
			met: 'given up',
		},
	])("of the explorer's client $name", async ({ ms, init, met }) => {
		answeringAfter(ms);

		const read = timedFetch(`${ORIGIN}/api/rows?page=1`, init).then(
			(answer) => answer.status,
			(err: Error) => err.message,
		);
		await vi.advanceTimersByTimeAsync(ms);

		expect(await read).toBe(met);
	});

	/** A door whose sends meet each of `outcomes` in turn, a dropped connection or an answer, the last one again. */
	function meeting(...outcomes: ('dropped' | (() => Response))[]): ReturnType<typeof vi.fn> {
		let n = 0;
		const door = vi.fn(async () => {
			const met = outcomes[Math.min(n++, outcomes.length - 1)]!;
			if (met === 'dropped') throw new TypeError('Failed to fetch');
			return met();
		});
		vi.stubGlobal('fetch', door);
		return door;
	}
	const built = () => Response.json({ built: true });
	const gateway = (status: number) => () => new Response('upstream connect error', { status });
	const own = (status: number) => () =>
		new Response(JSON.stringify({ detail: 'the catalog refused' }), {
			status,
			headers: { 'content-type': 'application/problem+json' },
		});
	const ask = (init: ReadInit = {}) =>
		readJSON(`${ORIGIN}/api/viewer/x`, v.object({ built: v.boolean() }), 'the viewer', init);

	it.each([
		{ name: 'a dropped connection', met: 'dropped' as const },
		{
			name: 'a dropped connection on a POST that changes nothing',
			met: 'dropped' as const,
			init: { method: 'POST', body: '{}', repeatable: true },
		},
		{ name: "a gateway's 502", met: gateway(502) },
		{ name: "a gateway's 503", met: gateway(503) },
		{ name: "a gateway's 504", met: gateway(504) },
	])(
		'that met $name is asked again, and answers',
		async ({ met, init }: { met: 'dropped' | (() => Response); init?: ReadInit }) => {
			const door = meeting(met, met, built);

			const read = ask(init);
			await vi.advanceTimersByTimeAsync(10_000);

			expect(await read).toEqual({ ok: true, data: { built: true } });
			expect(door).toHaveBeenCalledTimes(3);
		},
	);

	it('that no one answers is given up after its fourth ask, each wait longer than the last', async () => {
		const at: number[] = [];
		const door = meeting('dropped');
		door.mockImplementation(async () => {
			at.push(Date.now());
			throw new TypeError('Failed to fetch');
		});

		const read = ask();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(await read).toMatchObject({ ok: false, status: 0 });
		const waits = at.slice(1).map((t, i) => t - at[i]!);
		expect(waits).toHaveLength(3);
		expect(waits).toEqual([...waits].sort((a, b) => a - b));
	});

	it.each([
		{ name: "a service's own 502", met: own(502), init: {} },
		{ name: "a service's own 503 naming no time", met: own(503), init: {} },
		{ name: 'a dropped POST', met: 'dropped' as const, init: { method: 'POST', body: '{}' } },
	])('is asked once for $name', async ({ met, init }) => {
		const door = meeting(met);

		const read = ask(init);
		await vi.advanceTimersByTimeAsync(60_000);

		expect((await read).ok).toBe(false);
		expect(door).toHaveBeenCalledTimes(1);
	});
});
