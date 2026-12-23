import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readBytes, setSigner } from './client.ts';
import { CANCELLED, KEPT_READS, readLog } from './read-log.svelte.ts';
import { setServices } from './services.ts';

// The fetch seam tells the tab's list of each read of the viewer or search what its answer said it read: driven through
// `readBytes`, as a panel's data reads are, over a stand-in for the network.

const ORIGIN = 'https://workbench.example';
const SUMMARY = {
	door: '/api/rows',
	tables: [{ table: 'lake~acme$letters$chunks', version: 7 }],
	asked: 'rows 1 to 20',
	columns: ['doc_id'],
	rows: 11,
	bytes: 23437,
	ms: 9.6,
};

/** Answer every request with `answer`, given the request's own id. */
function network(answer: (requestId: string) => Response | Error): void {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: RequestInit) => {
			const res = answer(new Headers(init.headers).get('x-request-id') ?? '');
			if (res instanceof Error) throw res;
			return res;
		}),
	);
}

const ok = (headers: Record<string, string>): Response =>
	new Response('12345', { headers: { 'x-read-summary': JSON.stringify(SUMMARY), ...headers } });

const rows = () => readBytes('/api/viewer/api/rows?dataset=lake~acme%24letters', 'the viewer');

beforeEach(() => {
	vi.stubGlobal('location', new URL(`${ORIGIN}/datasets`));
	setServices({ viewer: '/api/viewer', search: '/api/search', annotator: '/api/annotator' });
	setSigner(async () => null);
	readLog.clear();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('lists a read as it is sent and what its answer said of itself, the annotator’s doors left out', async () => {
	let sent: string | undefined;
	network((id) => {
		sent ??= readLog.reads.at(-1)?.state;
		return ok({ 'x-request-id': id });
	});

	await rows();
	await readBytes('/api/annotator/api/me', 'the annotator');

	expect(sent).toBe('running');
	expect(readLog.reads).toHaveLength(1);
	expect(readLog.reads[0]).toMatchObject({
		service: 'viewer',
		path: '/api/rows',
		dataset: 'lake~acme$letters',
		state: 'answered',
		from: 'read',
		received: 5,
		summary: SUMMARY,
	});
});

it('tells an answer the pod kept, the browser’s copy proved unchanged, and one the browser never asked about again', async () => {
	const kept = JSON.stringify({ ...SUMMARY, bytes: 0, kept: { ms: 9.6, bytes: 23437 } });
	const answers: Record<string, string>[] = [
		{ 'x-read-summary': kept },
		{ 'x-read-unchanged': '2.1' },
		{ 'x-request-id': 'the-read-that-made-it' },
	];
	for (const headers of answers) {
		network((id) => ok({ 'x-request-id': id, ...headers }));
		await rows();
	}

	expect(readLog.reads.map((read) => read.from)).toEqual(['kept', 'browser', 'browser']);
});

it('is one read however often it was sent, its time the whole wait, no service having answered at first', async () => {
	vi.useFakeTimers();
	const answers = [
		new TypeError('Failed to fetch'),
		new Response('<html>', { status: 502, headers: { 'content-type': 'text/html' } }),
	];
	network((id) => answers.shift() ?? ok({ 'x-request-id': id }));

	const asked = rows();
	await vi.runAllTimersAsync();
	await asked;

	expect(readLog.reads).toHaveLength(1);
	expect(readLog.reads[0]).toMatchObject({ state: 'answered', resent: 2, from: 'read' });
	expect(readLog.reads[0]?.ms).toBeGreaterThanOrEqual(2000);
});

it('says why a read failed in the service’s words, that one the page gave up on was stopped, and that the person cancelled it where they did', async () => {
	network(() => Response.json({ detail: 'a sort is running' }, { status: 400 }));
	await rows();
	await vi.waitFor(() => expect(readLog.reads[0]?.why).toBe('a sort is running'));
	network(() => new DOMException('gone', 'AbortError'));
	await rows();
	network(() => CANCELLED);
	await rows();

	expect(readLog.reads.map(({ state, status, why }) => [state, status, why])).toEqual([
		['failed', 400, 'a sort is running'],
		['stopped', null, null],
		['stopped', null, 'Cancelled'],
	]);
});

it('keeps the tab’s last reads and says how many it let go', async () => {
	network((id) => ok({ 'x-request-id': id }));
	for (let i = 0; i < KEPT_READS + 3; i++) await rows();

	expect([readLog.reads.length, readLog.dropped]).toEqual([KEPT_READS, 3]);
});
