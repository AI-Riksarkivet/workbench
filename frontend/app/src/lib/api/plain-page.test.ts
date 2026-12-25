import { Float32, Schema, Table, tableToIPC, Uint64, Utf8, vectorFromArray } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { answerEntry } from './client.ts';
import { plainPageOf } from './datasets.api.ts';

/** One row of a table that keeps a `_score` of its own, as the viewer answers it: ranked by `ranked_by`, or listed. */
const page = (ranked_by: string | null) => {
	const table = new Table({
		_rowid: vectorFromArray([7n], new Uint64()),
		_score: vectorFromArray(['high'], new Utf8()),
		...(ranked_by === null ? {} : { [ranked_by]: vectorFromArray([0.25], new Float32()) }),
	});
	const said = {
		table: 't',
		qualified: 's~t',
		version: 1,
		committed_at: '2026-12-01',
		columns: [],
	};
	const meta = new Map([
		['page', JSON.stringify({ ...said, total: 1, offset: 0, limit: 1, ranked_by })],
	]);
	const answer = new Table(new Schema(table.schema.fields, meta), table.batches);
	const bytes = tableToIPC(answer, 'stream');
	return plainPageOf(answerEntry('rows', `/rows?ranked=${ranked_by}`, { bytes, etag: null }));
};

describe('what a page of a plain table was ranked by', () => {
	it('is the column its answer names, never a column of the table’s own', () => {
		expect(page(null).scores).toBeNull();
		expect(page('_distance').scores).toEqual(Float64Array.of(0.25));
	});
});
