import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The project's live feed against a door the test holds: each stream the feed opens is one the test answers, frame by
// frame, on a clock the test moves.

const door = vi.hoisted(() => ({ opened: [] as unknown[], answer: null as unknown }));
vi.mock('./client.ts', () => ({
	authorizedFetch: (url: string, init: RequestInit) =>
		(door.answer as (url: string, init: RequestInit) => Promise<Response>)(url, init),
}));

import { gathered, projectLive, seldom, type LiveEvent } from './live.svelte.ts';
import { setServices } from './services.ts';

setServices({ annotator: '/api/annotator', viewer: '/api/viewer' } as Parameters<
	typeof setServices
>[0]);

/** One stream the feed asked for: what the test says on it, and whether the feed gave it up. */
interface Asked {
	signal: AbortSignal;
	say: (event: string, data?: unknown) => void;
	answer: (status?: number) => void;
}

const asked = door.opened as Asked[];

beforeEach(() => {
	vi.useFakeTimers();
	// The middle of the jitter: a wait is its base exactly.
	vi.spyOn(Math, 'random').mockReturnValue(0.5);
	asked.length = 0;
	door.answer = (_url: string, init: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			const signal = init.signal as AbortSignal;
			const encoder = new TextEncoder();
			let body: ReadableStreamDefaultController<Uint8Array> | null = null;
			const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) });
			signal.addEventListener('abort', () => {
				reject(new DOMException('aborted', 'AbortError'));
				try {
					body?.error(new DOMException('aborted', 'AbortError'));
				} catch {
					// Already closed.
				}
			});
			asked.push({
				signal,
				answer: (status = 200) => resolve(new Response(status === 200 ? stream : null, { status })),
				say: (event, data = {}) =>
					body?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
			});
		});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

let projects = 0;
/** A feed of a project of this test's own, with what its listener was told; `leave` stops it. */
function listening(): {
	feed: ReturnType<typeof projectLive>;
	told: string[];
	leave: () => Promise<void>;
} {
	const feed = projectLive(`p${(projects += 1)}`);
	const told: string[] = [];
	const stop = feed.listen((event: LiveEvent) =>
		told.push('task' in event && event.task ? `${event.kind}:${event.task}` : event.kind),
	);
	return {
		feed,
		told,
		leave: async () => {
			stop();
			await vi.advanceTimersByTimeAsync(1000);
		},
	};
}

const pass = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
/** The stream the feed asked for at `index`, answered and saying it is open. */
async function open(index: number): Promise<Asked> {
	const stream = asked[index];
	if (!stream) throw new Error(`the feed asked for ${asked.length} streams, not ${index + 1}`);
	stream.answer();
	await pass();
	stream.say('ready', { heartbeat_seconds: 15 });
	await pass();
	return stream;
}

describe('a project’s live feed', () => {
	it('opens the next stream when told to renew and takes it over once open, reading nothing again', async () => {
		const { feed, told, leave } = listening();
		const first = await open(0);
		first.say('renew');
		await pass(1000);
		expect(asked).toHaveLength(2);
		// The first still tells everything while the next is opening.
		first.say('change', { kind: 'task', task: 't1' });
		await pass();
		expect(first.signal.aborted).toBe(false);
		const second = await open(1);
		second.say('change', { kind: 'task', task: 't2' });
		await pass();

		expect(first.signal.aborted).toBe(true);
		expect([feed.status, told]).toEqual(['live', ['task:t1', 'task:t2']]);
		await leave();
	});

	it('opens again at once after a stream ends, says it is lost when that fails, waits longer each time, and has its listeners read again once one opens', async () => {
		const { feed, told, leave } = listening();
		const first = await open(0);
		await pass(5000);
		first.say('end', { reason: 'token-expired' });
		await pass();
		expect([feed.status, asked.length]).toEqual(['connecting', 2]);

		asked[1]?.answer(503);
		await pass();
		expect(feed.status).toBe('lost');
		await pass(999);
		expect(asked).toHaveLength(2);
		await pass(1);
		expect(asked).toHaveLength(3);
		asked[2]?.answer(503);
		await pass(1999);
		expect(asked).toHaveLength(3);
		await pass(1);
		await open(3);

		expect([feed.status, told]).toEqual(['live', ['resync']]);
		await leave();
	});

	it('is off, with no word of a lost feed, where the door refuses the reader, and asks again a minute later', async () => {
		const { feed, told, leave } = listening();
		asked[0]?.answer(404);
		await pass();
		expect([feed.status, told]).toEqual(['off', ['resync']]);

		await pass(59_999);
		expect(asked).toHaveLength(1);
		await pass(1);
		const granted = await open(1);
		granted.say('end', { reason: 'forbidden' });
		await pass();

		expect([feed.status, told]).toEqual(['off', ['resync', 'resync', 'resync']]);
		await leave();
	});

	it('gives up a stream that does not say it is open within fifteen seconds, and one that falls silent', async () => {
		const { feed, leave } = listening();
		asked[0]?.answer();
		await pass(14_999);
		expect([feed.status, asked[0]?.signal.aborted]).toEqual(['connecting', false]);
		await pass(1);
		expect([feed.status, asked[0]?.signal.aborted]).toEqual(['lost', true]);

		await pass(1000);
		const second = await open(1);
		await pass(37_499);
		expect(second.signal.aborted).toBe(false);
		await pass(1);
		expect(second.signal.aborted).toBe(true);
		await leave();
	});
});

it('runs what changes ask for at once, then once for all that ask in the next fifteen seconds', async () => {
	let runs = 0;
	const whole = seldom(() => (runs += 1));
	whole.ask();
	await pass(0);
	expect(runs).toBe(1);

	for (let i = 0; i < 14; i += 1) {
		whole.ask();
		await pass(1000);
	}
	expect(runs).toBe(1);
	await pass(1000);
	expect(runs).toBe(2);
	// Nothing asked since: nothing runs.
	await pass(60_000);
	expect(runs).toBe(2);
	whole.stop();
});

describe('a burst gathered into one read', () => {
	it('is acted on once it pauses, and at the latest a second after it began', async () => {
		const flushed: string[][] = [];
		const reads = gathered<string>((seen) => flushed.push(seen));
		reads.add('a');
		await pass(200);
		reads.add('b');
		await pass(249);
		expect(flushed).toEqual([]);
		await pass(1);
		expect(flushed).toEqual([['a', 'b']]);

		// One change every 200 ms never pauses: it is still acted on, a second after its first.
		for (let i = 0; i < 6; i += 1) {
			reads.add(`c${i}`);
			await pass(200);
		}
		expect(flushed).toEqual([
			['a', 'b'],
			['c0', 'c1', 'c2', 'c3', 'c4'],
		]);
		reads.stop();
	});
});
