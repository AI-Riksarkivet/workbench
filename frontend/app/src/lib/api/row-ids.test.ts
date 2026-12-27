import { Binary, Int64, Schema, Table, tableToIPC, vectorFromArray } from 'apache-arrow';
import { expect, it } from 'vitest';
import { answerEntry } from './client.ts';
import { RowIds } from './row-ids.ts';

const BLOCK = 65_536;

it('finds the rows an answer names, whichever way each block is written, and no other', () => {
	const few = new Uint8Array(new Uint16Array([3, 65_535]).buffer);
	const many = new Uint8Array(BLOCK / 8);
	many[0] = 0b0000_0101;
	const table = new Table({
		block: vectorFromArray([0n, 70_000n], new Int64()),
		rows: vectorFromArray([few, many], new Binary()),
	});
	const counted = new Map([
		['matched', '4'],
		['total', '9'],
	]);
	const answer = new Table(new Schema(table.schema.fields, counted), table.batches);
	const found = RowIds.of(
		answerEntry('matches', '/matches', { bytes: tableToIPC(answer, 'stream'), etag: null }),
	);
	// Past 32 bits, where a row id of a table of many fragments lies.
	const far = 70_000 * BLOCK;
	const asked = [far, far + 1, far + 2, 3, 4, 65_535, BLOCK + 3];

	expect(asked.filter(found.tester())).toEqual([far, far + 2, 3, 65_535]);
	expect([found.matched, found.total]).toEqual([4, 9]);
});
