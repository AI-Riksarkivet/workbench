import { describe, expect, it } from 'vitest';
import type { ColumnInfo } from '@workbench/explorer-api';
import cases from './column-filter.cases.json' with { type: 'json' };
import { clauseOf, narrowedBy } from './column-filter';

describe('clauseOf', () => {
	// The search service's suite runs each clause on real tables
	// (`services/search/tests/test_a_filter_the_app_writes_finds_the_rows_it_names.py`).
	it.each(cases)('writes $column.name $op $value as $clause', ({ column, op, value, clause }) => {
		expect(clauseOf(column as ColumnInfo, op, value)).toBe(clause);
	});

	it.each<[ColumnInfo['type'], string[]]>([
		['text', ['', '  ']],
		['number', ['', 'twelve', '0x10', 'Infinity', '1 OR 1=1']],
		['boolean', ['maybe']],
		['date', ['31/01/2026', '12026-01-31']],
		['timestamp', ['2026-01-31', '12:00', '12026-01-31T12:00']],
		['time', ['noon', "12:00' OR 1=1"]],
	])('writes nothing for what a %s does not hold', (type, values) => {
		const written = values.map((value) => clauseOf({ name: 'column', type }, '=', value));

		expect(written).toEqual(values.map(() => null));
	});
});

describe('narrowedBy', () => {
	it.each([
		['', 'c'],
		['a = 1', 'a = 1 AND c'],
		['a = 1 or b = 2', '(a = 1 or b = 2) AND c'],
		['(a = 1 OR (b = 2)) AND d = 3', '(a = 1 OR (b = 2)) AND d = 3 AND c'],
		["`this or that` = 'one OR two'", "`this or that` = 'one OR two' AND c"],
	])('narrows %j as %j', (written, narrowed) => {
		expect(narrowedBy(written, 'c')).toBe(narrowed);
	});
});
