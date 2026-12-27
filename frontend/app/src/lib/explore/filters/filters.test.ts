import { describe, expect, it } from 'vitest';
import type { ColumnView } from '#lib/api/datasets.api.ts';
import {
	cellFilter,
	chipLabel,
	chipsOf,
	filterLabel,
	nothingMeets,
	readFilters,
	refusedWords,
	valueInput,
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

it.each([
	[
		'integer',
		[
			{ op: 'gte', value: '100' },
			{ op: 'lte', value: '25' },
		],
		true,
	],
	[
		'integer',
		[
			{ op: 'gte', value: '9' },
			{ op: 'lte', value: '25' },
		],
		false,
	],
	[
		'integer',
		[
			{ op: 'gt', value: '25' },
			{ op: 'lte', value: '25' },
		],
		true,
	],
	[
		'float',
		[
			{ op: 'gte', value: '25' },
			{ op: 'lte', value: '25' },
		],
		false,
	],
	[
		'date',
		[
			{ op: 'gte', value: '2026-05-02' },
			{ op: 'lt', value: '2026-05-01' },
		],
		true,
	],
	[
		'text',
		[
			{ op: 'eq', value: 'b' },
			{ op: 'eq', value: 'a' },
		],
		false,
	],
] as const)('tells what no %s can meet: %j', (kind, filters, nothing) => {
	expect(
		nothingMeets(
			filters.map((f) => ({ column: 'x', ...f })),
			kind,
		),
	).toBe(nothing);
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
