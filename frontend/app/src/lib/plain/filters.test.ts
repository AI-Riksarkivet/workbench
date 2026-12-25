import { describe, expect, it } from 'vitest';
import type { ColumnView } from '#lib/api/datasets.api.ts';
import { cellFilter, filterLabel, readFilters, valueInput } from './filters.ts';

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
				problem: 'its filters are not ones the workbench can read, so they were not used',
			});
		},
	);
});
