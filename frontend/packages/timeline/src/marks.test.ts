import { Rows } from '@workbench/arrow/rows';
import { tableFromArrays } from 'apache-arrow';
import { expect, it } from 'vitest';
import { markRows, marksOf } from './marks.ts';
import { contents } from './strip/strip.ts';

it('a table without the column its marks start in holds none that can be read, and one with no row holds none yet', () => {
	expect(marksOf(new Rows(tableFromArrays({ start: Int32Array.of(4) })))).toBeNull();
	expect(marksOf(new Rows(tableFromArrays({ time_start: new Int32Array() })))).toEqual([]);
	expect(marksOf(new Rows(tableFromArrays({ time_start: Int32Array.of(4) })))).toEqual([
		{ row: 0, start: 4, end: null, label: '', lane: '' },
	]);
});

it('lanes stand in the order they are given in, and each is told of in words, a line of overlapping marks too', () => {
	const mark = (row: number, lane: string, start: number, end: number | null) => ({
		row,
		lane,
		start,
		end,
		label: lane,
	});
	const { rows } = markRows(
		[mark(0, 'Horn', 0, 9), mark(1, 'Bell', 0, 9), mark(2, 'Bell', 4, 6), mark(3, '', 2, null)],
		{ num: 1, den: 1 },
		() => [0, 0, 0, 1],
		new Map(),
		{ lanes: ['Bell', 'Gull'] },
	);
	expect(rows.map((row) => `${row.name}: ${contents(row)}`)).toEqual([
		'Bell: 1 mark',
		'Bell, line 2: 1 mark',
		'Gull: 0 marks',
		'Horn: 1 mark',
		'Marks: 1 moment',
	]);
});
