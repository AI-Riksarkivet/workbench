import { Rows } from '@workbench/arrow/rows';
import { tableFromArrays } from 'apache-arrow';
import { expect, it } from 'vitest';
import { marksOf } from './marks.ts';

it('a table without the column its marks start in holds none that can be read, and one with no row holds none yet', () => {
	expect(marksOf(new Rows(tableFromArrays({ start: Int32Array.of(4) })))).toBeNull();
	expect(marksOf(new Rows(tableFromArrays({ time_start: new Int32Array() })))).toEqual([]);
	expect(marksOf(new Rows(tableFromArrays({ time_start: Int32Array.of(4) })))).toEqual([
		{ row: 0, start: 4, end: null, label: '', lane: '' },
	]);
});
