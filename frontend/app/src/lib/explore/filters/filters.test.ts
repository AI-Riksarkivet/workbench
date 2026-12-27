import { describe, expect, it } from 'vitest';
import type { ColumnView } from '#lib/api/datasets.api.ts';
import type { FilterOperator } from '@workbench/explorer-api/row-filters';
import {
	cellFilter,
	chipLabel,
	chipsOf,
	filterLabel,
	nothingMeets,
	readFilters,
	refusedWords,
	valueInput,
	withoutRefused,
} from './filters.ts';

const text: Pick<ColumnView, 'name' | 'kind' | 'operators'> = {
	name: 'note',
	kind: 'text',
	operators: ['contains', 'eq', 'ne', 'is_null', 'not_null'],
};
const flag = {
	...text,
	name: 'open',
	operators: ['is_true', 'is_false', 'is_null', 'not_null'],
} as const;

describe('a filter from a cell', () => {
	it.each([
		{
			name: 'its text',
			of: text,
			value: 'salt',
			op: 'eq',
			cut: false,
			filter: { column: 'note', op: 'eq', value: 'salt' },
		},
		{
			name: 'every other text',
			of: text,
			value: 'salt',
			op: 'ne',
			cut: false,
			filter: { column: 'note', op: 'ne', value: 'salt' },
		},
		{
			name: 'a null',
			of: text,
			value: null,
			op: 'eq',
			cut: false,
			filter: { column: 'note', op: 'is_null' },
		},
		{
			name: 'what is no null',
			of: text,
			value: null,
			op: 'ne',
			cut: false,
			filter: { column: 'note', op: 'not_null' },
		},
		{
			name: 'not true',
			of: flag,
			value: true,
			op: 'ne',
			cut: false,
			filter: { column: 'open', op: 'is_false' },
		},
		{
			name: 'a cell the page did not read, whose null is no value of it',
			of: text,
			value: null,
			op: 'eq',
			cut: true,
			filter: null,
		},
		{
			name: 'a text the page cut, which it cannot ask for',
			of: text,
			value: 'long',
			op: 'eq',
			cut: true,
			filter: null,
		},
		{
			name: 'a NaN, which nothing equals',
			of: { ...text, kind: 'float' },
			value: Number.NaN,
			op: 'eq',
			cut: false,
			filter: null,
		},
	] as const)('asks for $name', ({ of, value, op, cut, filter }) => {
		expect(cellFilter({ ...of, operators: [...of.operators] }, value, op, cut)).toEqual(filter);
	});
});

it("a moment stored finer than a browser's field for one holds is changed as text", () => {
	expect(valueInput('timestamp', '2026-01-02 03:04:05.123456').type).toBe('text');
	expect(valueInput('timestamp', '2026-01-02 03:04:05.123').type).toBe('datetime-local');
});

describe('a filter in words', () => {
	it.each([
		{ filter: { column: 'n', op: 'gte', value: '3' }, words: 'n ≥ 3' },
		{ filter: { column: 'note', op: 'contains', value: 'salt' }, words: 'note contains “salt”' },
		{ filter: { column: 'note', op: 'is_null' }, words: 'note is null' },
	] as const)('says $words', ({ filter, words }) => {
		expect(filterLabel(filter)).toBe(words);
	});
});

describe('filters in a link', () => {
	it.each(['where=n', 'where=n.like.3', 'where=n.gt', 'where=n.is_null.3', 'where=n.gt.3&where=x'])(
		'are all left out, saying so, for %s',
		(query) => {
			expect(readFilters(new URLSearchParams(query))).toEqual({
				filters: [],
				problem: 'they are not ones this workbench can read',
			});
		},
	);
});

describe('filters as chips', () => {
	const at = (op: 'gte' | 'lte' | 'ne', value: string, column = 'length') => ({
		column,
		op,
		value,
	});

	it('says the two ends of a range as one, wherever they stand, and every other filter by itself', () => {
		const filters = [at('lte', '40'), at('gte', '3', 'n'), at('gte', '20'), at('gte', '30')];
		expect(chipsOf(filters).map((chip) => chipLabel(chip, chip[0]!.column))).toEqual([
			'length 20 to 40',
			'n ≥ 3',
			'length ≥ 30',
		]);
	});

	it.each([
		['2026-03-09', '09/03/2026'],
		['2026-03-09T14:05', '09/03/2026, 14:05'],
		['2026-03-09 14:05:00+00:00', '09/03/2026, 14:05'],
		['2026-03-09T14:05:07', '2026-03-09T14:05:07'],
	])('says the moment %s as the app writes it: %s', (value, said) => {
		expect(filterLabel({ column: 'on', op: 'gte', value })).toBe(`on ≥ ${said}`);
	});
});

describe('what no value can meet', () => {
	const COLUMNS = {
		int64: 'integer',
		'decimal128(38, 30)': 'decimal',
		double: 'float',
		float: 'float',
		halffloat: 'float',
		date32: 'date',
		'timestamp[ns, tz=UTC]': 'timestamp',
		'time64[ns]': 'time',
		string: 'text',
	} as const;

	it.each([
		['int64', 'gte 100', 'lte 25', true],
		['int64', 'gte 9', 'lte 25', false],
		['int64', 'gt 25', 'lte 25', true],
		['int64', 'gte 9007199254740993', 'lte 9007199254740992', true],
		['int64', 'gt 9007199254740992', 'lte 9007199254740993', false],
		['decimal128(38, 30)', 'gte 0.100000000000000000000000000002', 'lte 0.1', true],
		['decimal128(38, 30)', 'gt 0.1', 'lt 0.100000000000000000000000000002', false],
		['decimal128(38, 30)', 'gt -1e-2', 'lte -0.02', true],
		['double', 'gte 25', 'lte 25', false],
		['double', 'gte 0.10000000001', 'lte 0.1', true],
		['float', 'gte 0.10000000001', 'lte 0.1', false],
		['halffloat', 'gte 0.10000000001', 'lte 0.1', false],
		['date32', 'gte 2026-05-02', 'lt 2026-05-01', true],
		['timestamp[ns, tz=UTC]', 'gte 2024-01-31T14:00:00+02:00', 'lte 2024-01-31T13:00:00Z', false],
		['timestamp[ns, tz=UTC]', 'gte 2024-01-31T12:30-01:00', 'lte 2024-01-31 13:00', true],
		[
			'timestamp[ns, tz=UTC]',
			'gte 2024-01-31T12:00:00.000000002Z',
			'lte 2024-01-31T12:00:00.000000001Z',
			true,
		],
		['timestamp[ns, tz=UTC]', 'gte 2024-02', 'lte 2024-01-31', false],
		['time64[ns]', 'gt 14:25', 'lte 14:25:00', true],
		['string', 'eq b', 'eq a', false],
	] as const)('is told of %s, %s and %s: %s', (arrow_type, low, high, nothing) => {
		const filters = [low, high].map((one) => {
			const [op, ...value] = one.split(' ');
			return { column: 'x', op: op as FilterOperator, value: value.join(' ') };
		});
		expect(nothingMeets(filters, { kind: COLUMNS[arrow_type], arrow_type })).toBe(nothing);
	});
});

it('lets go of the one filter refused, and not of another like it', () => {
	const held = ['salt', 'x', 'salt and'].map((value) => ({
		column: 'n',
		op: 'eq' as const,
		value,
	}));
	const isNull = { column: 'n', op: 'is_null' as const };
	expect(withoutRefused([...held, isNull], { column: 'n', op: 'eq', value: 'x' })).toEqual([
		held[0],
		held[2],
		isNull,
	]);
	expect(withoutRefused([...held, isNull], { ...isNull, value: null })).toEqual(held);
	expect(withoutRefused(held, { column: 'n', op: 'eq', value: 'y' })).toBeNull();
});

it.each([
	[
		"column 'length' holds whole numbers, and '0x10' is not one",
		"A filter was left out: Duration holds whole numbers, and '0x10' is not one.",
	],
	[
		"column 'length' holds int64 values, which the filter 'contains' does not apply to: eq, ne",
		'A filter was left out: Duration cannot be filtered that way.',
	],
])('says %s of a column by what it is called', (detail, said) => {
	expect(refusedWords('Duration', detail)).toBe(said);
});
