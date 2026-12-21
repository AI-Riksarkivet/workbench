import { afterEach, describe, expect, it, vi } from 'vitest';

import { activity } from './activity.svelte';
import { command, query, stored, timed, timedRead } from './reads.svelte';

/** A read whose every start waits for the test to answer it, in whatever order the test chooses. */
function heldRead() {
	const answer: ((value: string) => void)[] = [];
	const read = query(() => new Promise<string>((resolve) => answer.push(resolve)));
	return { read, answer };
}

/** Let every pending promise callback run: a read starts after its input is validated. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('query', () => {
	it('keeps the newest read when an older one lands after it', async () => {
		const { read, answer } = heldRead();
		const held = read();
		void held.refresh();
		await settle();

		answer[1]!('newer');
		await settle();
		answer[0]!('older');
		await settle();

		expect(held.current).toBe('newer');
		expect(held.loading).toBe(false);
	});

	it('stays loading while the newest read is out, though an older one landed', async () => {
		const { read, answer } = heldRead();
		const held = read();
		void held.refresh();
		await settle();

		answer[0]!('older');
		await settle();

		expect(held.loading).toBe(true);
		expect(held.current).toBeUndefined();
	});
});

describe('how long a read took', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('is the time from its start to its answer, kept with the answer and replaced by the next one’s', async () => {
		const now = vi.spyOn(performance, 'now');
		const { read, answer } = heldRead();
		now.mockReturnValue(1000);
		const held = read();
		await settle();
		expect(held.ms).toBeNull();
		now.mockReturnValue(1042);
		answer[0]!('first');
		await settle();
		expect(held.ms).toBe(42);

		now.mockReturnValue(2000);
		void held.refresh();
		await settle();
		// The answer shown is still the first's, so its time is too, until the next answers.
		expect(held.ms).toBe(42);
		now.mockReturnValue(2007);
		answer[1]!('second');
		await settle();
		expect(held.ms).toBe(7);
	});

	it('is, for a read a second caller awaits once answered, the time the read took and not the wait', async () => {
		const now = vi.spyOn(performance, 'now');
		const answer: ((value: string) => void)[] = [];
		const read = stored(
			'unchecked',
			(_key: string) => new Promise<string>((resolve) => answer.push(resolve)),
		);
		now.mockReturnValue(100);
		const first = timedRead(read('a'));
		await settle();
		now.mockReturnValue(160);
		answer[0]!('rows');
		expect(await first).toEqual({ value: 'rows', ms: 60 });
		now.mockReturnValue(900);
		expect(await timedRead(read('a'))).toEqual({ value: 'rows', ms: 60 });
		expect(answer).toHaveLength(1);
	});

	it('is, for a read made outside the layer, the time from its start to its answer', async () => {
		const now = vi.spyOn(performance, 'now');
		now.mockReturnValueOnce(500).mockReturnValueOnce(513);
		expect(await timed(async () => 'answered')).toEqual({ value: 'answered', ms: 13 });
	});
});

describe('a read made behind the page’s back', () => {
	it('keeps the answer it holds when the next attempt reaches none, says why, and takes a refusal that is about the reader', async () => {
		type Answer = { ok: true; data: string } | { ok: false; status: number; detail: string };
		const answers: Answer[] = [
			{ ok: true, data: 'the item' },
			{ ok: false, status: 502, detail: 'the annotator answered 502' },
			{ ok: false, status: 0, detail: 'no answer' },
			{ ok: true, data: 'the item, changed' },
			{ ok: false, status: 404, detail: 'no such item' },
		];
		const held = query(async () => answers.shift()!)();
		await held;
		const seen: [unknown, string | null][] = [];
		for (let i = 0; i < 4; i += 1) {
			await held.reread();
			seen.push([held.current, held.behind]);
		}

		expect(seen).toEqual([
			[{ ok: true, data: 'the item' }, 'the annotator answered 502'],
			[{ ok: true, data: 'the item' }, 'no answer'],
			[{ ok: true, data: 'the item, changed' }, null],
			[{ ok: false, status: 404, detail: 'no such item' }, null],
		]);
	});
});

describe('the instance cache', () => {
	it('answers the same arguments with the same instance, so a refresh reaches every holder', async () => {
		let runs = 0;
		const read = query('unchecked', async (id: string) => `${id}:${++runs}`);

		const first = read('a');
		await first;
		const again = read('a');
		const other = read('b');

		await other;
		expect(again).toBe(first);
		expect(other).not.toBe(first);
		// Read again within a second of settling: the burst is served by the settled read.
		expect(runs).toBe(2);
		await first.refresh();
		expect(again.current).toBe('a:3');

		// A data read that failed and that no view watches is not kept: the next ask is a new read.
		const failing = stored('unchecked', async (id: string) => {
			throw new Error(`no ${id}`);
		});
		const failed = failing('x');
		await expect(failed).rejects.toThrow('no x');
		await settle();
		expect(failing('x')).not.toBe(failed);
	});
});

describe('a command', () => {
	it('records a write that got no answer in the reader’s activity log as NOT CONFIRMED', async () => {
		const write = command('Save annotation letter-001', async () => ({
			ok: false as const,
			status: 0,
			detail: 'NOT CONFIRMED: the annotator gave no answer, so the write may have landed',
		}));

		await write();

		expect(activity.entries[0]).toMatchObject({
			label: 'Save annotation letter-001',
			ok: false,
			status: 0,
			detail: expect.stringMatching(/^NOT CONFIRMED/),
		});
	});
});
