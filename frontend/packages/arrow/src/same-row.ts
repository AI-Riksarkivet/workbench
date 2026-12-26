import type { Table } from 'apache-arrow';

/** Whether `row` of `now` is the label it is in `held`: a table has no word for one but what its columns say, so all of
 *  them must be the same. */
export function sameRow(held: Table, now: Table, row: number): boolean {
	return row < now.numRows && String(held.get(row)) === String(now.get(row));
}
