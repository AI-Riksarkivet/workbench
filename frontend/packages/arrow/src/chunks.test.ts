/**
 * Which chunks a view starts fetching: those it wants and neither holds nor has in flight, in its order, within the
 * bytes in flight, one always let through; and a failed fetch frees its bytes for the chunks behind it.
 */
import { describe, expect, it } from 'vitest';

import { ChunkReader, chunksToStart, type ChunkRef } from './chunks';

const chunk = (id: string, bytes: number): ChunkRef => ({
	id,
	fragment: 0,
	start: 0,
	end: 1,
	rows: 1,
	bytes,
	box: null,
	time: null,
});

describe('chunksToStart', () => {
	const [a, b, c, d] = [chunk('a', 3), chunk('b', 3), chunk('c', 1), chunk('d', 9)];

	it('starts the wanted in order within the limit, skipping what is held or in flight', () => {
		expect(chunksToStart([a, b, c], new Set(), new Map(), 6).map((r) => r.id)).toEqual(['a', 'b']);
		expect(
			chunksToStart([a, b, c], new Set(['a']), new Map([['b', 3]]), 6).map((r) => r.id),
		).toEqual(['c']);
	});

	it('lets one through whatever its size when none is in flight, and stops at the first that does not fit', () => {
		expect(chunksToStart([d, c], new Set(), new Map(), 6).map((r) => r.id)).toEqual(['d']);
		expect(chunksToStart([d, c], new Set(), new Map([['a', 3]]), 6).map((r) => r.id)).toEqual([]);
	});
});

describe('ChunkReader', () => {
	it('starts the next chunk when one in flight fails, and asks the failed one no more', async () => {
		const asked: string[] = [];
		const failed: string[] = [];
		const reader = new ChunkReader(
			'test-chunk',
			'a source',
			[chunk('gone', 5), chunk('next', 5)],
			(ref) => {
				asked.push(ref.id);
				return ref.id === 'gone'
					? Promise.reject(new Error('404'))
					: Promise.resolve(new Uint8Array());
			},
			() => {},
			(ref) => failed.push(ref.id),
			{ limit: 6 },
		);
		reader.want(() => true);
		await expect.poll(() => asked).toEqual(['gone', 'next']);
		reader.want(() => true);
		expect(asked).toEqual(['gone', 'next']);
		expect(failed).toEqual(['gone']);
		reader.dispose();
	});

	it('reads on past the chunks its caller already has, though it let them go', async () => {
		const asked: string[] = [];
		const kept = new Set<string>();
		const reader = new ChunkReader(
			'test-chunk-kept',
			'a source',
			[chunk('a', 5), chunk('b', 5), chunk('c', 5)],
			(ref) => {
				asked.push(ref.id);
				return Promise.resolve(new Uint8Array());
			},
			(ref) => {
				kept.add(ref.id);
				reader.release(ref.id);
			},
			() => {},
			{ limit: 6, has: (id) => kept.has(id) },
		);
		reader.want(() => true);
		await expect.poll(() => [...kept]).toEqual(['a', 'b', 'c']);
		expect(asked).toEqual(['a', 'b', 'c']);
		reader.dispose();
	});

	it('takes a chunk another reader of the same source holds, and reads one of the same id of another source', async () => {
		const asked: string[] = [];
		const read = (of: string): Promise<void> =>
			new Promise((resolve) => {
				new ChunkReader(
					'test-chunk-of',
					of,
					[chunk('0', 5)],
					() => {
						asked.push(of);
						return Promise.resolve(new Uint8Array());
					},
					() => resolve(),
					() => {},
				).want(() => true);
			});
		await read('one server');
		await read('one server');
		await read('another server');
		expect(asked).toEqual(['one server', 'another server']);
	});
});
