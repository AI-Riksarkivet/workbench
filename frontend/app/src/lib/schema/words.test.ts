import { describe, expect, it } from 'vitest';
import type { SchemaIndex, SchemaTable } from '#lib/api/datasets.api.ts';
import { coverage, storage, typeText } from './words.ts';

const index = (indexed_rows: number, unindexed_rows: number): SchemaIndex => ({
	name: 'text_idx',
	index_type: 'Inverted',
	columns: ['text'],
	language: null,
	metric: null,
	indexed_rows,
	unindexed_rows,
});

const stored = (row_count: number, deleted_rows: number, fragments: number) =>
	storage({ row_count, deleted_rows, fragments } as SchemaTable);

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
});

describe('a field’s type as a card says it', () => {
	it.each([
		['fixed_size_list<item: float>[768]', { vector_dim: 768 }, 'vector 768'],
		['extension<lance.blob.v2<BlobType>>', { is_blob: true }, 'blob'],
		['list<item: string>', {}, 'list<string>'],
		['timestamp[us, tz=UTC]', {}, 'timestamp'],
		['dictionary<values=string, indices=int32, ordered=0>', {}, 'string'],
		['struct<a: int64, b: string>', {}, 'struct'],
		['fixed_size_list<item: uint8>[64]', {}, 'list<uint8>'],
		['extension<arrow.uuid>', {}, 'uuid'],
		[
			'extension<arrow.fixed_shape_tensor[value_type=float, shape=[2,2]]>',
			{},
			'fixed_shape_tensor',
		],
		['extension<geoarrow.wkb<WkbType>>', {}, 'geoarrow.wkb'],
		['int64', {}, 'int64'],
	])('%s', (arrow_type, extra, said) => {
		expect(typeText({ arrow_type, vector_dim: null, is_blob: false, ...extra })).toBe(said);
	});
});
