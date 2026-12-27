import { afterEach, describe, expect, it, vi } from 'vitest';

import { reading } from './api/reading';
import { query, stored, timed, timedRead } from './reads.svelte';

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
		await settle();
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
		await settle();
		void held.refresh();
		await settle();

		answer[0]!('older');
		await settle();

		expect(held.loading).toBe(true);
		expect(held.current).toBeUndefined();
	});

	it('settles a refresh that another overtook once the later one has answered, and with its answer', async () => {
		const { read, answer } = heldRead();
		const held = read();
		await settle();
		answer[0]!('as it was');
		await held;
		const shown: (string | undefined)[] = [];
		void held.refresh().then(() => shown.push(held.current));
		await settle();
		void held.refresh();
		await settle();

		answer[1]!('overtaken');
		await settle();
		expect(shown).toEqual([]);
		answer[2]!('as it is');
		await settle();
		expect(shown).toEqual(['as it is']);
	});
});

describe('a read nobody has a use for', () => {
	/** A read whose request ends with its signal, and what each run was given. */
	function stoppable() {
		const runs: { signal: AbortSignal; answer: (value: string) => void }[] = [];
		const read = query(
			'unchecked',
			(_: string, { signal }) =>
				new Promise<string>((answer, refuse) => {
					runs.push({ signal, answer });
					signal.addEventListener('abort', () => refuse(signal.reason));
				}),
		);
		return { read, runs };
	}

	it('goes on for whoever awaits it, until the last caller that can stop has stopped', async () => {
		const { read, runs } = stoppable();
		const [one, two] = [new AbortController(), new AbortController()];
		const first = timedRead(read('a'), one.signal);
		const second = timedRead(read('a'), two.signal);
		await settle();
		one.abort();
		await expect(first).rejects.toThrow(/abort/i);
		expect(runs[0]!.signal.aborted).toBe(false);
		two.abort();
		await expect(second).rejects.toThrow(/abort/i);
		expect(runs[0]!.signal.aborted).toBe(true);

		const third = new AbortController();
		const [awaited, stopped] = [Promise.resolve(read('b')), timedRead(read('b'), third.signal)];
		await settle();
		third.abort();
		await expect(stopped).rejects.toThrow(/abort/i);
		runs[1]!.answer('rows');
		expect(await awaited).toBe('rows');
	});

	it('ends as a refresh overtakes it, whose answer its callers get', async () => {
		const { read, runs } = stoppable();
		const asked = Promise.resolve(read('a'));
		await settle();
		void read('a').refresh();
		await settle();
		expect(runs[0]!.signal.aborted).toBe(true);
		runs[1]!.answer('as it is');
		expect(await asked).toBe('as it is');
	});
});

describe('a read as it is held', () => {
	afterEach(() => vi.useRealTimers());

	it('is started where none is held, and never read again for being asked, however long after', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		let runs = 0;
		const read = query(async () => ++runs);
		expect(await read.held()).toBe(1);
		vi.setSystemTime(Date.now() + 60_000);
		expect(await read.held()).toBe(1);
		expect(await read()).toBe(2);
	});
});

describe('a refresh of a read', () => {
	afterEach(() => vi.useRealTimers());

	it('is the one read its call started: a read asked long after it settled, or never before, is not read twice', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		let runs = 0;
		const read = query(async () => ++runs);
		await read().refresh();
		expect([runs, read().current]).toEqual([1, 1]);

		vi.setSystemTime(Date.now() + 60_000);
		await read().refresh();
		expect([runs, read().current]).toEqual([2, 2]);
		vi.setSystemTime(Date.now() + 60_000);
		await read().reread();
		expect([runs, read().current]).toEqual([3, 3]);
	});

	it('is a read of its own where the one under way was already asked: a write may have landed since', async () => {
		const { read, answer } = heldRead();
		const held = read();
		await settle();
		const again = held.refresh();
		await settle();
		answer[0]!('before the write');
		answer[1]!('after it');
		await again;
		expect(held.current).toBe('after it');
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

describe('a data read of the dataset a page shows', () => {
	it('is asked again at once when the page moves to other versions, and answered as it was when it moves back', async () => {
		const asked: string[] = [];
		const read = stored('unchecked', async ({ dataset }: { dataset: string }) => {
			asked.push(reading.at(dataset));
			return reading.at(dataset);
		});
		const at = async (versions: string[]): Promise<string> => {
			reading.set('lake~a', versions);
			return read({ dataset: 'lake~a' });
		};
		expect(await at(['chunks@3'])).toBe('chunks@3');
		expect(await at(['chunks@2'])).toBe('chunks@2');
		expect(await at(['chunks@3'])).toBe('chunks@3');
		reading.leave(reading.set('lake~a', []));
		expect(asked).toEqual(['chunks@3', 'chunks@2']);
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
	it('reads again that no one awaits fail into `.error` alone, never an unhandled rejection; one awaited still rejects', async () => {
		const unhandled: unknown[] = [];
		const listen = (reason: unknown): void => void unhandled.push(reason);
		process.on('unhandledRejection', listen);
		try {
			let runs = 0;
			const held = query(async () => {
				runs += 1;
				if (runs > 1) throw new Error('api 410');
				return 'the page';
			})();
			await held;
			void held.refresh();
			void held.reread();
			await settle();
			await settle();

			expect(unhandled).toEqual([]);
			expect(held.error).toBeInstanceOf(Error);
			await expect(held.refresh()).rejects.toThrow('api 410');
		} finally {
			process.off('unhandledRejection', listen);
		}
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
