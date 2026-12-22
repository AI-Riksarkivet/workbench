/**
 * One filter of a plain table's rows as the viewer's rows door takes it (`viewer.services.row_filters.RowFilter`): the
 * `filter` parameter, repeated, each as JSON. The value is text whatever the column's type; the viewer converts it.
 */
import * as v from 'valibot';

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
