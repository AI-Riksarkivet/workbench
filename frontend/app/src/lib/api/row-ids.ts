/**
 * The rows a match finds, as the viewer answers them (`viewer.services.matches`): a set of row ids a map asks of each of
 * its points, whichever of them it holds and in whatever order they came. A row of the answer is one block of 65,536 row
 * ids (`block`) and which of them match (`rows`): their places in the block, ascending, or where that is longer, a bit
 * for every place.
 */
import type { Entry } from '@workbench/arrow/store';
import * as v from 'valibot';

/** The row ids a block holds, and the bytes of a bit for each. */
const BLOCK = 65_536;
const BITS = BLOCK / 8;

const Counted = v.object({ matched: v.number(), total: v.number() });

export class RowIds {
	readonly #blocks: ReadonlyMap<number, Uint8Array>;
	/** How many rows match, of how many there are in all. */
	readonly matched: number;
	readonly total: number;

	private constructor(
		blocks: ReadonlyMap<number, Uint8Array>,
		counts: v.InferOutput<typeof Counted>,
	) {
		this.#blocks = blocks;
		this.matched = counts.matched;
		this.total = counts.total;
	}

	static of(entry: Entry): RowIds {
		return entry.derive('row-ids', ({ rows }) => {
			const [numbers, held] = [rows.numbers('block'), rows.table.getChild('rows')];
			const blocks = new Map<number, Uint8Array>();
			numbers.forEach((block, i) => blocks.set(block, bitsOf(held?.get(i) as Uint8Array)));
			return new RowIds(
				blocks,
				v.parse(Counted, { matched: rows.metaJson('matched'), total: rows.metaJson('total') }),
			);
		});
	}

	/** Whether row `rowid` is one of them: asked of a map's points one after another, which lie block by block. */
	tester(): (rowid: number) => boolean {
		let [at, bits] = [-1, undefined as Uint8Array | undefined];
		return (rowid) => {
			const block = Math.floor(rowid / BLOCK);
			if (block !== at) [at, bits] = [block, this.#blocks.get(block)];
			if (bits === undefined) return false;
			const place = rowid - block * BLOCK;
			return ((bits[place >> 3]! >> (place & 7)) & 1) === 1;
		};
	}
}

/** A block's rows as a bit for each place, whichever way they were written. */
function bitsOf(written: Uint8Array): Uint8Array {
	if (written.length === BITS) return written;
	const [bits, places] = [new Uint8Array(BITS), new DataView(written.buffer, written.byteOffset)];
	for (let i = 0; i < written.length; i += 2) {
		const place = places.getUint16(i, true);
		bits[place >> 3]! |= 1 << (place & 7);
	}
	return bits;
}
