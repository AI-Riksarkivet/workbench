import type { Table } from 'apache-arrow';
import type { TimeBase } from '@workbench/timeline/time-base';
import { RowProjection, type AnnoRow } from '#lib/labels/annotation-rows.ts';

/**
 * The rows the canvas's panels read, projected from its table (`RowProjection`): kept across tables that only grew, a
 * row projected again only once an edit changed it (`changed`), and every row once the edits they were projected under
 * are gone (`invalidate`). Each of the two is a change a reader of `project` sees.
 */
export class ProjectedRows {
	#revision = $state(0);
	#projection: RowProjection | null = null;
	readonly #stale = new Set<number>();

	/** A pending edit changed row `i`. */
	changed(i: number): void {
		this.#stale.add(i);
		this.#revision += 1;
	}

	/** The edits the rows were projected under are gone: every row is projected again, even from a table that only
	 *  grew. */
	invalidate(): void {
		this.#projection = null;
		this.#stale.clear();
		this.#revision += 1;
	}

	/** Every row of `table`, its times as units of `base`, its pending edits (`overrides`) winning over the table. */
	project(table: Table, base: TimeBase | null, overrides: ReadonlyMap<string, string>): AnnoRow[] {
		void this.#revision;
		let projection = this.#projection;
		if (projection?.table !== table || projection.base !== base) {
			projection = RowProjection.of(table, base, projection);
			this.#projection = projection;
		}
		for (const i of this.#stale) projection.forget(i);
		this.#stale.clear();
		return projection.all(overrides);
	}
}
