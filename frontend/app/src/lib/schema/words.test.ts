import { describe, expect, it } from 'vitest';
import type { SchemaIndex, SchemaTable } from '#lib/api/datasets.api.ts';
import { coverage, indexKind, storage, typeText } from './words.ts';

const index = (indexed_rows: number, unindexed_rows: number): SchemaIndex => ({
	name: 'text_idx',
	index_type: 'Inverted',
	method: null,
	columns: ['text'],
	language: null,
	metric: null,
	indexed_rows,
	unindexed_rows,
});

const LANCES = { target_rows: 1_048_576, deleted_share: 0.1 };
const stored = (
	row_count: number,
	deleted_rows: number,
	fragments: number,
	compaction: SchemaTable['compaction'] = LANCES,
) => storage({ row_count, deleted_rows, fragments, compaction });

describe('what the schema says of an index and of a table’s files', () => {
	it('says how many rows an index leaves uncovered, and nothing of one that covers them all', () => {
		expect(coverage(index(110, 30))).toBe(
			'30 of 140 rows are not indexed: a search reads them unindexed',
		);
		expect(coverage(index(139, 1))).toBe(
			'1 of 140 rows is not indexed: a search reads it unindexed',
		);
		expect(coverage(index(140, 0))).toBeNull();
	});

	it('marks deleted rows past the tenth Lance’s compaction rewrites them at, and says fewer without a mark', () => {
		expect(stored(89, 11, 1)).toMatchObject({ text: '11 deleted rows', marked: true });
		expect(stored(90, 10, 1)).toMatchObject({ text: '10 deleted rows', marked: false });
		expect(stored(90, 0, 1)).toBeNull();
	});

	it('says how few fragments the rows would fill where there are more, by Lance’s own target', () => {
		expect(stored(10, 0, 3)).toMatchObject({ text: '3 fragments', marked: false });
		expect(stored(10, 0, 3)?.detail).toContain('would fit in 1');
		expect(stored(2_000_000, 0, 2)?.detail).not.toContain('would fit');
	});

	it('goes by the table’s own settings where it has them', () => {
		const own = { target_rows: 100, deleted_share: 0.5 };
		expect(stored(600, 0, 6, own)?.detail).toBe('Its rows are in 6 fragments.');
		expect(stored(60, 40, 1, own)).toMatchObject({ marked: false });
		expect(stored(40, 60, 1, own)?.detail).toContain('past 50%, compaction rewrites');
		expect(stored(1, 99, 1, { ...own, deleted_share: null })).toMatchObject({ marked: false });
	});

	it('names Lance’s substring index in words', () => {
		expect(indexKind({ ...index(1, 0), index_type: 'FM' })).toBe('Substring');
	});
});

describe('a field’s type as a card says it', () => {
	it.each([
		['fixed_size_list<item: float>[768]', { vector_dim: 768 }, 'vector 768'],
		['extension<lance.blob.v2<BlobType>>', { is_blob: true }, 'file'],
		['list<item: string>', {}, 'list of text'],
		['timestamp[us, tz=UTC]', {}, 'date and time'],
		['dictionary<values=string, indices=int32, ordered=0>', {}, 'text'],
		['struct<a: int64, b: string>', {}, 'record'],
		['fixed_size_list<item: uint8>[64]', {}, 'list of numbers'],
		['extension<arrow.uuid>', {}, 'uuid'],
		[
			'extension<arrow.fixed_shape_tensor[value_type=float, shape=[2,2]]>',
			{},
			'fixed_shape_tensor',
		],
		['extension<geoarrow.wkb<WkbType>>', {}, 'geoarrow.wkb'],
		['decimal128(9, 2)', {}, 'number'],
	])('%s', (arrow_type, extra, said) => {
		expect(typeText({ arrow_type, vector_dim: null, is_blob: false, ...extra })).toBe(said);
	});
});
