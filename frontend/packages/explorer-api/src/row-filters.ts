/**
 * One filter of a table's rows, as every door that takes one does (`workbench.lancekit.row_filters.RowFilter`): the
 * `filter` parameter, repeated, each as JSON. The value is text whatever the column's type; the service converts it.
 */
import * as v from 'valibot';

/** What a column holds, as the services tell it from its type (`workbench.lancekit.cell_kinds`). */
export const COLUMN_KINDS = [
	'text',
	'integer',
	'float',
	'decimal',
	'boolean',
	'timestamp',
	'date',
	'time',
	'duration',
	'uuid',
	'vector',
	'json',
	'binary',
	'blob',
	'other',
] as const;

export const FILTER_OPERATORS = [
	'eq',
	'ne',
	'contains',
	'lt',
	'lte',
	'gt',
	'gte',
	'is_true',
	'is_false',
	'is_null',
	'not_null',
] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export const RowFilter = v.object({
	column: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
	op: v.picklist(FILTER_OPERATORS),
	value: v.optional(v.pipe(v.string(), v.maxLength(500))),
});
export type RowFilter = v.InferOutput<typeof RowFilter>;

/** Add each of `filters` to `params`, as the doors read them. */
export function askFilters(params: URLSearchParams, filters: readonly RowFilter[]): void {
	for (const filter of filters) params.append('filter', JSON.stringify(filter));
}

/** The column a filter names a topic by whichever of the dataset's topic layers holds it, where the table has none called
 *  so (`workbench.lancekit.row_filters.asked_of`). */
export const TOPIC = 'topic';
