import {
	DateDay,
	Decimal,
	DenseUnion,
	DurationMicrosecond,
	Field,
	Float32,
	Float64,
	FixedSizeList,
	Int64,
	List,
	makeData,
	makeVector,
	Struct,
	TimeMicrosecond,
	TimestampMicrosecond,
	Uint64,
	Utf8,
	vectorFromArray,
	type DataType,
	type Vector,
} from 'apache-arrow';
import { cellValue } from '@workbench/explorer-api';
import { describe, expect, it } from 'vitest';
import type { ColumnView } from '#lib/api/datasets.api.ts';
import { cellDetail, cellText, DETAIL_CHARS } from './cells.ts';

/** One cell of `type` whose buffer holds `values`, as a one-row vector. */
const one = (type: DataType, values: ArrayLike<number> | ArrayLike<bigint>): Vector =>
	makeVector(makeData({ type, length: 1, nullCount: 0, data: values } as never));

/** -12.34 at scale 2: the unscaled -1234 as a 128-bit two's complement integer, four little-endian words. */
const decimal = one(
	new Decimal(2, 10, 128),
	new Uint32Array([0xfffffb2e, 0xffffffff, 0xffffffff, 0xffffffff]),
);
/** A union of a decimal and text holding the decimal, as hits fused from corpora that type a column apart. */
const union = makeVector(
	makeData({
		type: new DenseUnion(
			[0, 1],
			[new Field('decimal', new Decimal(2, 10, 128)), new Field('string', new Utf8())],
		),
		length: 1,
		nullCount: 0,
		typeIds: new Int8Array([0]),
		valueOffsets: new Int32Array([0]),
		children: [decimal.data[0]!, vectorFromArray([] as string[], new Utf8()).data[0]!],
	}),
);

describe('a plain cell as text, from its Arrow value and its column type', () => {
	it.each([
		['text', vectorFromArray(['abcdef']), false, 'abcd…'],
		['text', vectorFromArray(['abcd']), false, 'abcd'],
		['integer', vectorFromArray([9007199254740993n], new Int64()), false, '9007199254740993'],
		[
			'vector',
			vectorFromArray(
				[[0.5, -1, 0, 0, 0, 0, 0, 2]],
				new FixedSizeList(8, new Field('item', new Float32())),
			),
			false,
			'[0.500, -1.000, 0.000, 0.000, 0.000, 0.000, …] · 8d',
		],
		['vector', null, true, '8d'],
		['binary', null, true, 'bytes'],
		[
			'blob',
			vectorFromArray([{ size: 9293n }], new Struct([new Field('size', new Uint64())])),
			false,
			'9.1 KiB',
		],
		['float', vectorFromArray([0.13], new Float32()), false, '0.13'],
		['float', vectorFromArray([0.12999999523162842], new Float64()), false, '0.12999999523162842'],
		['decimal', decimal, false, '-12.34'],
		['decimal', union, false, '-12.34'],
		['duration', one(new DurationMicrosecond(), new BigInt64Array([1_500_000n])), false, '1.5 s'],
		[
			'time',
			one(new TimeMicrosecond(), new BigInt64Array([11_045_123_456n])),
			false,
			'03:04:05.123456',
		],
		['time', one(new TimeMicrosecond(), new BigInt64Array([11_045_000_000n])), false, '03:04:05'],
		[
			'timestamp',
			one(new TimestampMicrosecond(), new BigInt64Array([1_704_164_645_123_456n])),
			false,
			'2024-01-02 03:04:05.123456',
		],
		[
			'timestamp',
			one(new TimestampMicrosecond('UTC'), new BigInt64Array([1_601_641_600_000_000n])),
			false,
			'2020-10-02 12:26:40+00:00',
		],
		['date', one(new DateDay(), new Int32Array([19724])), false, '2024-01-02'],
		[
			'json',
			vectorFromArray([['coast', 'trade']], new List(new Field('item', new Utf8()))),
			false,
			'["co…',
		],
		['text', vectorFromArray([null], new Utf8()), false, ''],
	] as const)('%s %o (unread %s) reads %j', (kind, vector, unread, text) => {
		const column: Pick<ColumnView, 'kind' | 'dim'> = { kind, dim: kind === 'vector' ? 8 : null };
		expect(cellText(column, cellValue(vector as Vector | null, 0), 4, unread)).toBe(text);
	});
});

describe('a cell in a row’s detail says what was left out of it', () => {
	const long = 'a'.repeat(DETAIL_CHARS + 1);
	it.each([
		['text', 'whole', false, 'whole', null],
		['text', long, false, `${'a'.repeat(65_536)}…`, 'the first 65,536 characters'],
		['text', null, false, null, null],
		['vector', [0.5, 1], false, '[0.500, 1.000] · 2d', null],
		[
			'vector',
			Array(8).fill(0),
			false,
			'[0.000, 0.000, 0.000, 0.000, 0.000, 0.000, …] · 8d',
			'the first 6 of 8 values',
		],
		[
			'json',
			Array(50).fill(1),
			false,
			`[${Array(50).fill(1).join(',')}]`,
			'the first 50 items, the most a read takes',
		],
		['binary', null, true, 'bytes', 'not read here'],
	] as const)('%s: %#', (kind, value, unread, text, cut) => {
		expect(cellDetail({ kind, dim: null }, value, unread)).toEqual({ text, cut });
	});
});
