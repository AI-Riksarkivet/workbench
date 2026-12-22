/**
 * How the results table orders and narrows the hits it was given, in the page alone: a column sorted, a least number or
 * a text each column must hold. Beside the table rather than in it, so the panel counts and downloads the rows the
 * table lists. The hits are never changed: a row is known by its key, so a selection outlives any order.
 */
import type { Hit } from '@workbench/explorer-api';
import type { TableColumn } from './columns.ts';

/** The columns that hold no value: neither sorted nor filtered. */
const VALUELESS: ReadonlySet<string> = new Set(['play', 'thumbnail']);

export const holdsValue = (column: TableColumn): boolean => !VALUELESS.has(column.key);

/** A column's comparable value: the number behind a numeric column, else its text in small letters. */
function comparable(column: TableColumn, hit: Hit): number | string | null {
	if (column.numeric) return column.sortValue ? column.sortValue(hit) : null;
	return column.render(hit).toLowerCase();
}

export class HitTableView {
	sortKey = $state<string | null>(null);
	sortDir = $state<'asc' | 'desc'>('desc');
	/** What each column must hold, by its key: the least number, or a text within it; empty for any. */
	filters = $state<Record<string, string>>({});
	/** Whether the row of filter fields is drawn. */
	filtering = $state(false);

	toggleSort(column: TableColumn): void {
		if (!holdsValue(column)) return;
		if (this.sortKey === column.key) this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
		else {
			this.sortKey = column.key;
			// A relevance or a time is read highest first.
			this.sortDir = 'desc';
		}
	}

	/** Show the filter fields, or put them away with what they hold. */
	toggleFilters(): void {
		this.filtering = !this.filtering;
		if (!this.filtering) this.filters = {};
	}

	/** Whether `hit` holds what `column`'s field asks; a number field that holds no number asks nothing. */
	#passes(column: TableColumn, hit: Hit): boolean {
		const asked = this.filters[column.key]?.trim();
		if (!asked) return true;
		const value = comparable(column, hit);
		if (column.numeric) {
			const least = Number(asked);
			return Number.isNaN(least) || (typeof value === 'number' && value >= least);
		}
		return typeof value === 'string' && value.includes(asked.toLowerCase());
	}

	/** `hits` as the table lists them, narrowed by the fields of the `shown` columns and sorted by one of `all`. */
	listed(hits: readonly Hit[], shown: readonly TableColumn[], all: readonly TableColumn[]): Hit[] {
		const kept = hits.filter((hit) => shown.every((column) => this.#passes(column, hit)));
		const by = all.find((column) => column.key === this.sortKey);
		if (!by) return kept;
		const direction = this.sortDir === 'asc' ? 1 : -1;
		return kept.sort((a, b) => {
			const [x, y] = [comparable(by, a), comparable(by, b)];
			// What holds nothing is last, whichever way the rest go.
			if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
			const order =
				typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
			return order * direction;
		});
	}
}
