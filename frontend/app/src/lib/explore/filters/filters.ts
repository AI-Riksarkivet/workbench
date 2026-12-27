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
import type { FilterColumn, RefusedFilter } from '@workbench/explorer-api';
import { formatDateTime, formatDay } from '#lib/dates.ts';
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

/** A value as a chip says it: a day or a moment as the app writes every other, a number as it stands, a text quoted. A
 *  moment told to the second or finer stands as it was asked, since the app's own way of writing one leaves that out. */
function valueLabel(value: string): string {
	const [, day, time, finer = ''] =
		/^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::([\d.]+))?(?:Z|[+-]00:?00)?)?$/.exec(value) ?? [];
	if (day !== undefined && !Number.isNaN(Date.parse(day)))
		if (time === undefined) return formatDay(`${day}T00:00`);
		else if (/^[0.]*$/.test(finer)) return formatDateTime(`${day}T${time}`);
	return /^[\d.:TZ+-]+$/.test(value) ? value : `“${value}”`;
}

/** A filter in one line, as its chip says it, its column called `name`: "n ≥ 3", "note contains “salt”", "note is null". */
export function filterLabel({ column, op, value }: RowFilter, name = column): string {
	const words = `${name} ${WORDS[op].short}`;
	return takesValue(op) ? `${words} ${valueLabel(value ?? '')}` : words;
}

/** The filters as a panel's chips: each by itself, but for the two ends of a range, which are one. */
export function chipsOf(filters: readonly RowFilter[]): RowFilter[][] {
	const chips: RowFilter[][] = [];
	for (const filter of filters) {
		const other = { gte: 'lte', lte: 'gte' }[filter.op as string];
		const half = chips.find(
			([held, more]) => more === undefined && held?.op === other && held?.column === filter.column,
		);
		if (half) half.push(filter);
		else chips.push([filter]);
	}
	return chips;
}

/** The ends of the range a chip's filters ask for, an open one empty; null where they ask for none. */
export function rangeOf(chip: readonly RowFilter[]): { low: string; high: string } | null {
	const end = (op: FilterOperator): string => chip.find((f) => f.op === op)?.value ?? '';
	const [low, high] = [end('gte'), end('lte')];
	return low === '' && high === '' ? null : { low, high };
}

/** A chip's words: {@link filterLabel}'s, or a range's, "Duration 20 to 40". */
export function chipLabel(chip: readonly RowFilter[], name: string): string {
	const [first, second] = chip;
	const range = rangeOf(chip);
	if (first === undefined) return '';
	if (second === undefined || range === null) return filterLabel(first, name);
	return `${name} ${valueLabel(range.low)} to ${valueLabel(range.high)}`;
}

/** A number as it is written, exactly: its digits, and how many of them stand after the point. */
function digitsOf(text: string): { digits: bigint; after: number } | null {
	const [, sign, whole = '', part = '', power = '0'] =
		/^([+-]?)(\d*)\.?(\d*)(?:[eE]([+-]?\d{1,3}))?$/.exec(text.trim()) ?? [];
	if (whole + part === '') return null;
	const digits = BigInt(whole + part);
	return { digits: sign === '-' ? -digits : digits, after: part.length - Number(power) };
}

/** The nanoseconds of a moment, a day or a time of day; one that names no offset is UTC, as the service reads it. */
function nanosecondsOf(text: string): bigint | null {
	const [, day = '1970-01-01', time = '00:00', second = '00', part = '', sign, hours, minutes] =
		/^(?:(\d{4}-\d\d-\d\d)(?:[T ](?=\d)|$))?(?:(\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d):?(\d\d))?)?$/.exec(
			text.trim(),
		) ?? [];
	const at = text.trim() === '' ? NaN : Date.parse(`${day}T${time}:${second}Z`);
	if (Number.isNaN(at)) return null;
	const ahead = Number(hours ?? 0) * 60 + Number(minutes ?? 0);
	const moment = at - (sign === '-' ? -ahead : ahead) * 60_000;
	return BigInt(moment) * 1_000_000n + BigInt(part.padEnd(9, '0'));
}

const order = (a: bigint | number, b: bigint | number): number => (a < b ? -1 : a > b ? 1 : 0);

/** How `a` and `b` stand to each other as values of a column, below 0 where `a` comes first, compared as the service does;
 *  null where that is not known here. */
function compared(
	a: string,
	b: string,
	{ kind, arrow_type }: Pick<FilterColumn, 'kind' | 'arrow_type'>,
): number | null {
	if (isMoment(kind)) {
		const [one, other] = [nanosecondsOf(a), nanosecondsOf(b)];
		return one === null || other === null ? null : order(one, other);
	}
	if (!['integer', 'float', 'decimal', 'duration'].includes(kind)) return null;
	const [one, other] = [digitsOf(a), digitsOf(b)];
	if (one === null || other === null) return null;
	if (kind === 'float') {
		// Two numbers that a column stores as one are one to it.
		const stored = { double: Number, float: Math.fround }[arrow_type];
		return stored === undefined ? null : order(stored(Number(a)), stored(Number(b)));
	}
	const after = Math.max(one.after, other.after);
	const scaled = (n: typeof one): bigint => n.digits * 10n ** BigInt(after - n.after);
	return order(scaled(one), scaled(other));
}

/** Whether no value of a column can meet all of `filters`, which are of it: one is asked to be more than another lets it
 *  be. False too where that cannot be told. */
export function nothingMeets(
	filters: readonly RowFilter[],
	column: Pick<FilterColumn, 'kind' | 'arrow_type'>,
): boolean {
	const of = (...ops: FilterOperator[]): RowFilter[] =>
		filters.filter(({ op }) => ops.includes(op));
	return of('gt', 'gte', 'eq').some(({ op, value: least = '' }) =>
		of('lt', 'lte', 'eq').some(({ op: under, value: most = '' }) => {
			const stands = compared(least, most, column);
			if (stands === null) return false;
			return stands > 0 || (stands === 0 && (op === 'gt' || under === 'lt'));
		}),
	);
}

/** `filters` without the one a service refused, or null where they hold none such. */
export function withoutRefused(
	filters: readonly RowFilter[],
	refused: RefusedFilter,
): RowFilter[] | null {
	const left = filters.filter(
		(f) =>
			f.column !== refused.column ||
			f.op !== refused.op ||
			(f.value ?? null) !== (refused.value ?? null),
	);
	return left.length === filters.length ? null : left;
}

/** Why a filter on the column called `name` was refused with `detail` (`workbench.lancekit.row_filters.FilterRefused`):
 *  what the column holds where the value is none of it. */
export function refusedWords(name: string, detail: string): string {
	const holds = /^column '[^']*' (holds .* is not one)$/.exec(detail)?.[1];
	return `${name} ${holds ?? 'cannot be filtered that way'}`;
}

/** What is said of the filters a link, a view or a service left out, each for its reason of `why`. */
export const leftOutWords = (why: readonly string[]): string =>
	`${why.length === 1 ? 'A filter was' : 'Filters were'} left out: ${why.join('; ')}.`;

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
	/** What it is called on the screen, where that is not its name. */
	label?: string;
	/** Whether the dataset's description names it. */
	described?: boolean;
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

/** `filters` without those naming a column that `columns` lacks, and why each such column's are left out. */
export function fitFilters(
	filters: readonly RowFilter[],
	columns: readonly string[],
): { filters: readonly RowFilter[]; leftOut: readonly string[] } {
	const gone = goneFilters(filters, columns);
	return {
		filters: filters.filter((f) => !gone.includes(f)),
		leftOut: [...new Set(gone.map((f) => `there is no column ${f.column}`))],
	};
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

/** The filters a link carries; one it cannot read leaves every one out, and `leftOut` says why: rows narrowed by some of
 *  a link's filters are not the rows its sender saw. */
export function readFilters(params: Pick<URLSearchParams, 'getAll'>): {
	filters: RowFilter[];
	leftOut: readonly string[];
} {
	const asked = params.getAll(FILTER_PARAM).map((one) => {
		const [column = '', op = '', ...rest] = one.split('.');
		return rest.length > 0 ? { column, op, value: rest.join('.') } : { column, op };
	});
	const filters = parseFilters(asked);
	return filters === null || filters.some((f) => takesValue(f.op) !== (f.value !== undefined))
		? {
				filters: [],
				leftOut: ['not every filter of this link can be read here, so none is used'],
			}
		: { filters, leftOut: [] };
}
