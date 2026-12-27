/**
 * The filters of a dataset's items or of a plain table's rows: a column, an operator and a value, as every door that
 * takes them does (`workbench.lancekit.row_filters`), and how each is worded, typed in, carried by a link and kept in a
 * view.
 *
 * Which operators a column takes is the server's answer (`operators`): nothing here decides it. A value is
 * kept as the text a person typed or a cell holds, and the server converts it by the column's own type, refusing by
 * name what the type does not hold.
 *
 * In a link a filter is `where=<column>.<operator>[.<value>]`, repeated: Lance lets no column's name hold a period
 * (`lance_docs/lance/guide/read_and_write.md` § Filter push-down), so the first two end the name and the operator, and
 * what follows is the value whole.
 *
 * Pure, so each wording and the round trip are testable without a browser.
 */
import * as v from 'valibot';
import type { Distribution } from '@workbench/atlas';
import type { FilterColumn } from '@workbench/explorer-api';
import { RowFilter, type FilterOperator } from '@workbench/explorer-api/row-filters';

/** The most filters one read takes (`workbench.lancekit.row_filters.MAX_FILTERS`). */
export const MAX_FILTERS = 12;

/** An operator as a person reads it: `long` in the list it is picked from, `short` between a chip's column and value. */
const WORDS: Record<FilterOperator, { long: string; short: string }> = {
	eq: { long: 'is', short: 'is' },
	ne: { long: 'is not', short: 'is not' },
	contains: { long: 'contains', short: 'contains' },
	lt: { long: 'is less than', short: '<' },
	lte: { long: 'is at most', short: '≤' },
	gt: { long: 'is more than', short: '>' },
	gte: { long: 'is at least', short: '≥' },
	is_true: { long: 'is true', short: 'is true' },
	is_false: { long: 'is false', short: 'is false' },
	is_null: { long: 'is empty (null)', short: 'is null' },
	not_null: { long: 'is not empty', short: 'is not null' },
};
const MOMENTS: Partial<Record<FilterOperator, string>> = {
	lt: 'is before',
	lte: 'is at or before',
	gt: 'is after',
	gte: 'is at or after',
};
const VALUELESS: ReadonlySet<FilterOperator> = new Set([
	'is_true',
	'is_false',
	'is_null',
	'not_null',
]);

export const takesValue = (op: FilterOperator): boolean => !VALUELESS.has(op);

const isMoment = (kind: FilterColumn['kind']): boolean =>
	kind === 'timestamp' || kind === 'date' || kind === 'time';

/** `op` as the list of a column's operators writes it: a date comes before another, a number is less than one. */
export const operatorWords = (op: FilterOperator, kind: FilterColumn['kind']): string =>
	(isMoment(kind) ? MOMENTS[op] : undefined) ?? WORDS[op].long;

/** A filter in one line, as its chip says it, its column called `name`: "n ≥ 3", "note contains “salt”", "note is null". */
export function filterLabel({ column, op, value }: RowFilter, name = column): string {
	if (!takesValue(op)) return `${name} ${WORDS[op].short}`;
	const words = WORDS[op].short;
	return `${name} ${words} ${/^[\d.:TZ+-]+$/.test(value ?? '') ? value : `“${value ?? ''}”`}`;
}

/** The field a value of `kind` is typed in: its `type`, and the least step a browser lets through. */
export function valueInput(
	kind: FilterColumn['kind'],
	stored = '',
): { type: string; step?: string } {
	// The browser's own field for a moment holds milliseconds at the finest, and shows nothing of one stored finer.
	if (isMoment(kind) && /\.\d{4,}/.test(stored)) return { type: 'text' };
	if (kind === 'date') return { type: 'date' };
	if (kind === 'time') return { type: 'time', step: 'any' };
	if (kind === 'timestamp') return { type: 'datetime-local', step: 'any' };
	if (kind === 'integer') return { type: 'number', step: '1' };
	if (kind === 'float' || kind === 'decimal' || kind === 'duration')
		return { type: 'number', step: 'any' };
	return { type: 'text' };
}

/** A stored value as its field shows it: a moment's field takes no zone, and a zoned column's values are UTC. */
export const valueShown = (kind: FilterColumn['kind'], value: string): string =>
	kind === 'timestamp' ? value.replace(' ', 'T').replace(/(Z|[+-]00:?00)$/, '') : value;

/** What a filter may be made of: a column, its kind and its type, and what may be asked of it. */
export type Filterable = Pick<FilterColumn, 'name' | 'kind' | 'arrow_type' | 'operators'> & {
	/** What the dataset's description calls it, where it names it. */
	described?: string | undefined;
};

/** Whether a range may be asked of a column: from a value to another, both among what is asked for. */
export const takesRange = (column: Filterable): boolean =>
	column.operators.includes('gte') && column.operators.includes('lte');

/** Whether the viewer counts a column's values for a filter to be chosen from: names and numbers, and no moment. */
export const hasValues = ({ kind, operators }: Filterable): boolean =>
	operators.includes('eq') && ['text', 'integer', 'float', 'decimal'].includes(kind);

/** The longest name a distribution holds whole (`lance_atlas.distribution.NAME_CHARS`): one this long may be cut. */
const WHOLE_NAME = 200;

/** The values a filter on a column is picked from, each with how many rows hold it: its most frequent ones, where they
 *  are few enough that these say most of the column; none where they are not, so that a list of them would tell little. */
export function valuesOf(spread: Distribution): { value: string; count: number }[] {
	if (spread.kind !== 'category') return [];
	const values = spread.categories.map((value, i) => ({ value, count: spread.counts[i] ?? 0 }));
	const listed = values.reduce((sum, { count }) => sum + count, 0);
	return listed < spread.others ? [] : values.filter(({ value }) => value.length < WHOLE_NAME);
}

/** The filters that ask for `column` from `low` to `high`, an end left empty being open. */
export const rangeFilters = (column: string, low: string, high: string): RowFilter[] => [
	...(low === '' ? [] : [{ column, op: 'gte' as const, value: low }]),
	...(high === '' ? [] : [{ column, op: 'lte' as const, value: high }]),
];

/** The filter a cell's menu offers: the rows holding its value (`eq`), or every other one (`ne`); null where a filter
 *  cannot ask for it (a column taking no equality, a number that is none, a cell the page holds in `partial` or not at
 *  all, whose value nobody here knows). */
export function cellFilter(
	column: Pick<FilterColumn, 'name' | 'kind' | 'operators'>,
	value: unknown,
	op: 'eq' | 'ne',
	partial = false,
): RowFilter | null {
	const has = (wanted: FilterOperator): boolean => column.operators.includes(wanted);
	if (partial) return null;
	if (value === null || value === undefined) {
		const wanted = op === 'eq' ? 'is_null' : 'not_null';
		return has(wanted) ? { column: column.name, op: wanted } : null;
	}
	if (typeof value === 'boolean') {
		const wanted = value === (op === 'eq') ? 'is_true' : 'is_false';
		return has(wanted) ? { column: column.name, op: wanted } : null;
	}
	if (!has(op) || typeof value === 'object') return null;
	if (typeof value === 'number' && !Number.isFinite(value)) return null;
	return { column: column.name, op, value: String(value) };
}

/** The filters of `filters` naming a column that `columns` lacks. */
export function goneFilters(
	filters: readonly RowFilter[],
	columns: readonly string[],
): RowFilter[] {
	const held = new Set(columns);
	return filters.filter((f) => !held.has(f.column));
}

/** `value` as filters, or null where it is not a list of them: a stored view's are read through here. */
export function parseFilters(value: unknown): RowFilter[] | null {
	const parsed = v.safeParse(v.pipe(v.array(RowFilter), v.maxLength(MAX_FILTERS)), value);
	return parsed.success ? parsed.output : null;
}

/** The link's parameter a filter is written in, repeated. */
export const FILTER_PARAM = 'where';

const written = ({ column, op, value }: RowFilter): string =>
	takesValue(op) ? `${column}.${op}.${value ?? ''}` : `${column}.${op}`;

/** `out` with each filter written. */
export function writeFilters(out: URLSearchParams, filters: readonly RowFilter[]): void {
	for (const filter of filters) out.append(FILTER_PARAM, written(filter));
}

/** The filters a link carries; one it cannot read leaves every one out, and `problem` says so: rows narrowed by some of
 *  a link's filters are not the rows its sender saw. */
export function readFilters(params: Pick<URLSearchParams, 'getAll'>): {
	filters: RowFilter[];
	problem: string | null;
} {
	const asked = params.getAll(FILTER_PARAM).map((one) => {
		const [column = '', op = '', ...rest] = one.split('.');
		return rest.length > 0 ? { column, op, value: rest.join('.') } : { column, op };
	});
	const filters = parseFilters(asked);
	return filters === null || filters.some((f) => takesValue(f.op) !== (f.value !== undefined))
		? {
				filters: [],
				problem: 'they are not ones this workbench can read',
			}
		: { filters, problem: null };
}
