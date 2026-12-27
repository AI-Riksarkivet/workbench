// The lakehouse the reading of many people reads from (`scripts/readings/people_readings.py`, `make people-readings`): what
// stands between the services and a directory catalog over RustFS, all on the loopback.
//
//   - The store: a proxy to RustFS that waits STORE_DELAY_MS before each request, as a store across a network does to its
//     first byte, and counts the requests and bytes by the access key each was signed with. It forwards them unsigned:
//     anyone may read the bucket, and the key was already read here.
//   - The catalog: the directory catalog's REST doors with what a lakehouse adds to them: a table's description vends each
//     person a storage key of their own and names the table's identity, and every version is asked of the catalog. Each
//     call waits CATALOG_DELAY_MS. What the catalog answered is kept, so its own speed is no part of the reading.
//   - The admin: what was counted, and its reset.
//
// The ports and upstreams are named by the environment; no credential is.
import { createHash } from 'node:crypto';

const { env } = process;
const named = (name: string): string => {
	const value = env[name];
	if (value === undefined) throw new Error(`${name} is not set`);
	return value;
};
const RUSTFS = named('RUSTFS_URL');
const CATALOG = named('CATALOG_URL');
const STORE_PORT = Number(named('STORE_PORT'));
const STORE_DELAY = Number(named('STORE_DELAY_MS'));
const CATALOG_DELAY = Number(named('CATALOG_DELAY_MS'));
/** Whether a call with no token is answered, for a reading of services with sign-in off (`scripts/readings/label_readings.py`). */
const OPEN = env.CATALOG_OPEN === '1';
const HOST = '127.0.0.1';
const KEY_LASTS_MS = 3_600_000;

interface Tally {
	requests: number;
	bytes: number;
}

class Counts {
	private now = 0;
	private most = 0;
	private total: Tally = { requests: 0, bytes: 0 };
	private kinds = new Map<string, Tally>();
	private people = new Set<string>();
	private statuses = new Map<number, number>();

	reset(): void {
		this.most = this.now;
		this.total = { requests: 0, bytes: 0 };
		this.kinds = new Map();
		this.people = new Set();
		this.statuses = new Map();
	}

	begin(): void {
		this.now += 1;
		this.most = Math.max(this.most, this.now);
	}

	end(kind: string, person: string, status: number, bytes: number): void {
		this.now -= 1;
		const held = this.kinds.get(kind) ?? { requests: 0, bytes: 0 };
		this.kinds.set(kind, held);
		for (const tally of [this.total, held]) {
			tally.requests += 1;
			tally.bytes += bytes;
		}
		this.people.add(person);
		this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
	}

	told(): object {
		return {
			...this.total,
			most_at_once: this.most,
			by_kind: Object.fromEntries(this.kinds),
			by_status: Object.fromEntries(this.statuses),
			people: this.people.size,
		};
	}
}

const store = new Counts();
const catalog = new Counts();

/** What part of a table a request to the store reads, from its path. */
function kindOf(url: URL): string {
	if (url.searchParams.has('list-type')) return 'list';
	const part = /\/(_indices|data|_versions|_transactions)\//.exec(url.pathname)?.[1];
	return (
		{ _indices: 'index', data: 'data', _versions: 'version', _transactions: 'transaction' }[
			part ?? ''
		] ?? 'other'
	);
}

/** The headers a proxy passes on, less those that are its own connection's or that ``unsent`` names. */
function passed(headers: Headers, unsent: string[]): Headers {
	const out = new Headers(headers);
	for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'host', ...unsent])
		out.delete(name);
	return out;
}

Bun.serve({
	hostname: HOST,
	port: STORE_PORT,
	idleTimeout: 0,
	async fetch(request) {
		const url = new URL(request.url);
		const signed = request.headers.get('authorization') ?? '';
		const key = /Credential=([^/]+)\//.exec(signed)?.[1] ?? 'unsigned';
		store.begin();
		await Bun.sleep(STORE_DELAY);
		const answer = await fetch(RUSTFS + url.pathname + url.search, {
			method: request.method,
			headers: passed(request.headers, [
				'authorization',
				'x-amz-date',
				'x-amz-content-sha256',
				'x-amz-security-token',
			]),
		});
		const body = await answer.arrayBuffer();
		store.end(kindOf(url), key, answer.status, body.byteLength);
		// A HEAD's answer names the length of the body it does not carry.
		const headers = passed(answer.headers, request.method === 'HEAD' ? [] : ['content-length']);
		return new Response(request.method === 'HEAD' ? null : body, {
			status: answer.status,
			headers,
		});
	},
});

/** Who a call's token names, or null where it carries none. The services verified it; nothing is decided by it here. */
function subjectOf(request: Request): string | null {
	const claims = (request.headers.get('authorization') ?? '').split('.')[1];
	if (claims === undefined) return null;
	const { sub } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { sub?: string };
	return sub ?? null;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A table's description as the lakehouse gives it to ``subject``: a key of theirs, and the table's identity. */
function described(body: ArrayBuffer, subject: string, path: string): string {
	const told = JSON.parse(new TextDecoder().decode(body)) as { properties?: object };
	return JSON.stringify({
		...told,
		managed_versioning: true,
		properties: { ...told.properties, 'sjobod.uuid': digest(path).slice(0, 32) },
		storage_options: {
			aws_access_key_id: `PERSON${digest(subject).slice(0, 14).toUpperCase()}`,
			// The store's proxy takes the key's name and drops the signature.
			aws_secret_access_key: 'not-a-secret',
			aws_endpoint: `http://${HOST}:${STORE_PORT}`,
			aws_region: 'us-east-1',
			allow_http: 'true',
			virtual_hosted_style_request: 'false',
			expires_at_millis: String(Date.now() + KEY_LASTS_MS),
		},
	});
}

interface Kept {
	status: number;
	type: string;
	body: ArrayBuffer;
}
const kept = new Map<string, Kept>();

Bun.serve({
	hostname: HOST,
	port: Number(named('CATALOG_PORT')),
	idleTimeout: 0,
	async fetch(request) {
		const url = new URL(request.url);
		const door = url.pathname.replace(/^\/v1\/(namespace|table)\/[^/]+\//, '$1/');
		const subject = subjectOf(request) ?? (OPEN ? 'nobody' : null);
		catalog.begin();
		const asked = await request.arrayBuffer();
		await Bun.sleep(CATALOG_DELAY);
		if (subject === null) {
			catalog.end(door, 'nobody', 401, 0);
			return Response.json({ error: 'no token', code: 11 }, { status: 401 });
		}
		const path = url.pathname + url.search;
		const which = `${request.method} ${path}\n${new TextDecoder().decode(asked)}`;
		let answer = kept.get(which);
		if (answer === undefined) {
			const type = request.headers.get('content-type');
			const got = await fetch(CATALOG + path, {
				method: request.method,
				...(type === null ? {} : { headers: { 'content-type': type } }),
				...(asked.byteLength > 0 ? { body: asked } : {}),
			});
			answer = {
				status: got.status,
				type: got.headers.get('content-type') ?? 'application/json',
				body: await got.arrayBuffer(),
			};
			if (got.ok) kept.set(which, answer);
		}
		const body =
			door === 'table/describe' && answer.status === 200
				? described(answer.body, subject, url.pathname)
				: answer.body;
		catalog.end(
			door,
			subject,
			answer.status,
			typeof body === 'string' ? body.length : body.byteLength,
		);
		return new Response(body, { status: answer.status, headers: { 'content-type': answer.type } });
	},
});

Bun.serve({
	hostname: HOST,
	port: Number(named('ADMIN_PORT')),
	fetch(request) {
		if (request.method === 'POST') {
			store.reset();
			catalog.reset();
		}
		// The processor time this process has taken, so a reading shows that it was not what people waited for.
		const { user, system } = process.cpuUsage();
		return Response.json({
			store: store.told(),
			catalog: catalog.told(),
			cpu_seconds: (user + system) / 1e6,
		});
	},
});
