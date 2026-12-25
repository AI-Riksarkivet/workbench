import {
	Binary,
	Bool,
	DateDay,
	Decimal,
	DenseUnion,
	DurationMicrosecond,
	DurationNanosecond,
	Field,
	FixedSizeBinary,
	Float16,
	Float32,
	Float64,
	FixedSizeList,
	Int8,
	Int32,
	Int64,
	LargeList,
	List,
	makeData,
	makeVector,
	Schema,
	Struct,
	Table,
	TimeMicrosecond,
	TimeNanosecond,
	TimestampMicrosecond,
	TimestampMillisecond,
	TimestampNanosecond,
	TimestampSecond,
	Uint64,
	Utf8,
	vectorFromArray,
	type DataType,
	type Vector,
} from 'apache-arrow';
import { Rows } from '@workbench/explorer-api';
import { describe, expect, it } from 'vitest';
import { cellDetail, cellText, DETAIL_CHARS, leftOut, unreadWhy, unsortable } from './cells.ts';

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

/** The first row's value of an answer whose one column is `vector`, its field named as `extension` where it is one of
 *  Arrow's or Lance's own types. */
const cell = (vector: Vector, extension?: string): unknown => {
	const said = new Map(extension === undefined ? [] : [['ARROW:extension:name', extension]]);
	const schema = new Schema([new Field('c', vector.type, true, said)]);
	return new Rows(new Table(schema, { c: vector })).value('c', 0);
};

/** `unscaled` as a 256-bit two's complement integer, eight little-endian words. */
const wide = (unscaled: bigint): Uint32Array =>
	Uint32Array.from({ length: 8 }, (_, i) => Number(BigInt.asUintN(32, unscaled >> BigInt(32 * i))));

/** A list whose one item is `item`'s one value. */
const listed = (item: Vector, list: List | LargeList): Vector =>
	makeVector(
		makeData({
			type: list,
			length: 1,
			nullCount: 0,
			valueOffsets:
				list instanceof LargeList ? new BigInt64Array([0n, 1n]) : new Int32Array([0, 1]),
			child: item.data[0]!,
		} as never),
	);
const nanos = one(new TimestampNanosecond(), new BigInt64Array([1_704_164_645_123_456_789n]));

describe('a plain cell as text, from its Arrow value and its column type', () => {
	it.each([
		['text', vectorFromArray(['abcdef']), 'abcd…'],
		['text', vectorFromArray(['abcd']), 'abcd'],
		['integer', vectorFromArray([9007199254740993n], new Int64()), '9007199254740993'],
		[
			'vector',
			vectorFromArray(
				[[0.5, -1, 0, 0, 0, 0, 0, 2]],
				new FixedSizeList(8, new Field('item', new Float32())),
			),
			'[0.500, -1.000, 0.000, 0.000, 0.000, 0.000, …] · 8d',
		],
		[
			'blob',
			vectorFromArray([{ size: 9293n }], new Struct([new Field('size', new Uint64())])),
			'9.1 KiB',
		],
		[
			'blob',
			vectorFromArray([{ size: null }], new Struct([new Field('size', new Uint64())])),
			'linked file',
		],
		['float', vectorFromArray([0.13], new Float32()), '0.13'],
		['float', vectorFromArray([0.12999999523162842], new Float64()), '0.12999999523162842'],
		['decimal', decimal, '-12.34'],
		['decimal', union, '-12.34'],
		['duration', one(new DurationMicrosecond(), new BigInt64Array([1_500_000n])), '1.5 s'],
		[
			'duration',
			one(new DurationNanosecond(), new BigInt64Array([31_536_000_123_456_789n])),
			'31536000.123456789 s',
		],
		['duration', one(new DurationNanosecond(), new BigInt64Array([-1n])), '-0.000000001 s'],
		['time', one(new TimeMicrosecond(), new BigInt64Array([11_045_123_456n])), '03:04:05.123456'],
		['time', one(new TimeMicrosecond(), new BigInt64Array([11_045_000_000n])), '03:04:05'],
		[
			'timestamp',
			one(new TimestampMicrosecond(), new BigInt64Array([1_704_164_645_123_456n])),
			'2024-01-02 03:04:05.123456',
		],
		[
			'timestamp',
			one(new TimestampMicrosecond('UTC'), new BigInt64Array([1_601_641_600_000_000n])),
			'2020-10-02 12:26:40 UTC',
		],
		['date', one(new DateDay(), new Int32Array([19724])), '2024-01-02'],
		[
			'json',
			vectorFromArray([['coast', 'trade']], new List(new Field('item', new Utf8()))),
			'["co…',
		],
		['text', vectorFromArray([null], new Utf8()), ''],
	] as const)('%s %o reads %j', (kind, vector, text) => {
		expect(cellText({ kind }, cell(vector as Vector), 4)).toBe(text);
	});

	it.each([
		// 256 bits, past the 128 arrow-js's own text of a decimal looks at.
		['decimal', one(new Decimal(2, 50, 256), wide(110n)), '1.10'],
		['decimal', one(new Decimal(2, 50, 256), wide(-225n)), '-2.25'],
		[
			'decimal',
			one(
				new Decimal(2, 50, 256),
				wide(1_000_000_000_000_000_000_000_000_000_000_000_000_000_000_007n),
			),
			'10000000000000000000000000000000000000000000.07',
		],
		// Hundreds, which a negative scale counts.
		['decimal', one(new Decimal(-2, 10, 128), new Uint32Array([12, 0, 0, 0])), '1200'],
		['decimal', one(new Decimal(-2, 10, 128), new Uint32Array([0, 0, 0, 0])), '0'],
		[
			'time',
			one(new TimeNanosecond(), new BigInt64Array([3_723_000_000_004n])),
			'01:02:03.000000004',
		],
		['timestamp', nanos, '2024-01-02 03:04:05.123456789'],
		[
			'timestamp',
			one(new TimestampMillisecond(), new BigInt64Array([1_704_164_645_120n])),
			'2024-01-02 03:04:05.120',
		],
		[
			'timestamp',
			one(new TimestampMillisecond(), new BigInt64Array([-1n])),
			'1969-12-31 23:59:59.999',
		],
		// Past the years a date may hold, its count as it stands.
		[
			'timestamp',
			one(new TimestampSecond(), new BigInt64Array([2n ** 62n])),
			'4611686018427387904',
		],
		[
			'json',
			listed(nanos, new List(new Field('item', nanos.type))),
			'["2024-01-02T03:04:05.123456789"]',
		],
		[
			'json',
			listed(nanos, new LargeList(new Field('item', nanos.type))),
			'["2024-01-02T03:04:05.123456789"]',
		],
		[
			'json',
			vectorFromArray(
				[{ who: null, at: 2 }],
				new Struct([new Field('who', new Utf8(), true), new Field('at', new Int32(), true)]),
			),
			'{"who":null,"at":2}',
		],
		[
			'json',
			vectorFromArray([[1.5, Number.NaN]], new List(new Field('item', new Float64()))),
			'[1.5,"NaN"]',
		],
		[
			'json',
			vectorFromArray(
				[{ bytes: new Uint8Array([1, 2, 3]) }],
				new Struct([new Field('bytes', new Binary(), true)]),
			),
			'{"bytes":"3 B"}',
		],
		['float', vectorFromArray([0.0999755859375], new Float16()), '0.1'],
		['boolean', vectorFromArray([true], new Bool()), 'true'],
	] as const)('a %s cell is whole and exact: %#', (kind, vector, text) => {
		expect(cellText({ kind }, cell(vector as Vector), 100)).toBe(text);
	});

	it.each([
		[
			'uuid',
			'arrow.uuid',
			one(
				new FixedSizeBinary(16),
				Uint8Array.from({ length: 16 }, (_, i) => i * 17),
			),
			'00112233-4455-6677-8899-aabbccddeeff',
		],
		['json', 'arrow.json', vectorFromArray(['{"a": 1}'], new Utf8()), '{"a": 1}'],
		['boolean', 'arrow.bool8', vectorFromArray([1], new Int8()), 'true'],
		['float', 'lance.bfloat16', one(new FixedSizeBinary(2), new Uint8Array([0xc0, 0x3f])), '1.5'],
		// One no reader here knows is what it is stored as.
		['integer', 'someone.elses', vectorFromArray([7], new Int8()), '7'],
	] as const)('a %s stored as %s is read as what it is', (kind, extension, vector, text) => {
		expect(cellText({ kind }, cell(vector as Vector, extension), 100)).toBe(text);
	});

	it('a vector of a type of its own is read by its item’s', () => {
		const halves = one(new FixedSizeBinary(2), new Uint8Array([0xc0, 0x3f, 0x20, 0xc0]));
		const item = new Field(
			'item',
			new FixedSizeBinary(2),
			true,
			new Map([['ARROW:extension:name', 'lance.bfloat16']]),
		);
		const vector = makeVector(
			makeData({
				type: new FixedSizeList(2, item),
				length: 1,
				nullCount: 0,
				child: makeData({
					type: new FixedSizeBinary(2),
					length: 2,
					nullCount: 0,
					data: halves.data[0]!.values as Uint8Array,
				}),
			}),
		);
		expect(cellText({ kind: 'vector' }, cell(vector), 100)).toBe('[1.500, -2.500] · 2d');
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
		['json', Array(50).fill(1), false, `[${Array(50).fill(1).join(',')}]`, null],
		['json', Array(51).fill(1), false, `[${Array(50).fill(1).join(',')},…]`, 'the first 50 items'],
		// It may be null as well as bytes: nothing here knows.
		['binary', null, true, 'not read here', null],
	] as const)('%s: %#', (kind, value, unread, text, cut) => {
		expect(cellDetail({ kind }, value, unread)).toEqual({ text, cut });
	});
});

describe('what a page of rows says of the columns it did not read', () => {
	const columns = [
		{ name: 'outline', kind: 'json' },
		{ name: 'emb', kind: 'vector' },
		{ name: 'scan', kind: 'binary' },
		{ name: 'parts', kind: 'json' },
	] as const;

	it.each([
		[['emb', 'scan'], null],
		[['emb', 'outline'], 'outline left out'],
		[['outline', 'parts'], 'outline, parts left out'],
	])('%j', (unread, text) => {
		// No page lists a vector or a binary value; a nested one is left out only where a page's are too large.
		expect(leftOut({ columns, unread: new Set(unread) })?.text ?? null).toBe(text);
	});

	it('tells a column too large to list from one Lance reads by no name', () => {
		const odd = { name: 'a`b', kind: 'vector' } as const;
		expect(
			leftOut({ columns: [...columns, odd], unread: new Set(['a`b', 'emb', 'parts']) }),
		).toEqual({
			text: 'parts, a`b left out',
			detail:
				'The values of parts are too large to list together. Open a row to see its own. Lance reads no column whose name holds a backtick: a`b.',
		});
	});

	it.each([
		[{ name: 'emb', kind: 'vector' }, true, 'Not read in a list. Open the row to see it.'],
		[{ name: 'emb', kind: 'vector' }, false, 'Not read in a list'],
		// Its bytes are not in the opened row either.
		[{ name: 'raw', kind: 'binary' }, true, 'The bytes of a binary column are not read here'],
		[{ name: 'a`b', kind: 'text' }, true, 'Lance reads no column whose name holds a backtick'],
	] as const)('a cell of %j', (column, opens, why) => {
		expect(unreadWhy(column, opens)).toBe(why);
	});

	it.each([
		[{ name: 'half', kind: 'float', arrow_type: 'fixed_size_binary[2]' }, 'bfloat16'],
		[{ name: 'outline', kind: 'other', arrow_type: 'struct<a: int64>' }, 'struct'],
		[{ name: 'emb', kind: 'vector', arrow_type: 'fixed_size_list<item: float>[2]' }, 'vector'],
	] as const)('why no rows are sorted by %j', (column, held) => {
		expect(unsortable(column)).toBe(
			`Lance does not order ${held} values, so ${column.name} cannot be sorted`,
		);
	});
});
