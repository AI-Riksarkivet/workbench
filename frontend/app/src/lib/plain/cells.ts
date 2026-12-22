/**
 * A plain table's cell as text, written in the browser from the cell's value and its column's kind: the
 * viewer answers each column with the type Lance read it as (`docs/design/data-path.md` §5), which
 * `cellValue` reads as plain JavaScript by that type (a decimal as its digits, a duration as seconds, a time
 * or a timestamp as ISO text); text arrives already cut at the read to one character past
 * {@link PAGE_CHARS} (a page) or {@link DETAIL_CHARS} (a row's detail), a list to 50 items, a blob as its
 * size. A column the answer did not read (a plain binary column, and a vector in a page: its page's
 * `unread`) arrives as nulls and is written from what its column says. Pure, so the table and the row panel
 * write a cell the same way.
 */
import type { ColumnView } from '#lib/api/datasets.api.ts';

/** How many characters of a text or JSON cell a page shows; the viewer reads one more, so a longer cell
 *  says it was cut (`viewer.services.plain_rows.PAGE_CHARS`). */
export const PAGE_CHARS = 240;
/** How many a row's detail shows (`viewer.services.plain_rows.DETAIL_CHARS`). */
export const DETAIL_CHARS = 65536;
/** How many items of a list a read takes (`viewer.services.plain_rows.LIST_ITEMS`). */
const LIST_ITEMS = 50;
/** How many of a vector's values a cell shows. */
const VECTOR_HEAD = 6;

/** A byte count a person reads. */
function bytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

const clip = (text: string, chars: number): string =>
	text.length > chars ? `${text.slice(0, chars)}…` : text;

/** JSON text of a plain value. */
const json = (value: unknown): string => JSON.stringify(value);

/** A number as a vector's head writes it. */
const headValue = (n: unknown): string => (typeof n === 'number' ? n.toFixed(3) : String(n));

/**
 * One cell as text: `value` as `cellValue` reads it, `chars` the characters its answer cut text to, and
 * `unread` when its answer did not read the column.
 */
export function cellText(
	column: Pick<ColumnView, 'kind' | 'dim'>,
	value: unknown,
	chars: number,
	unread = false,
): string {
	if (unread) {
		if (column.kind === 'vector') return column.dim === null ? 'vector' : `${column.dim}d`;
		return column.kind === 'binary' || column.kind === 'blob' ? 'bytes' : '';
	}
	if (value === null || value === undefined) return '';
	switch (column.kind) {
		case 'text':
			return clip(String(value), chars);
		case 'vector': {
			const values = Array.isArray(value) ? (value as unknown[]) : [];
			const head = values.slice(0, VECTOR_HEAD).map(headValue);
			return `[${head.join(', ')}${values.length > head.length ? ', …' : ''}] · ${values.length}d`;
		}
		case 'binary':
			return value instanceof Uint8Array ? bytes(value.length) : 'bytes';
		case 'blob': {
			// The viewer answers a blob cell as its size alone.
			const size = typeof value === 'object' && 'size' in value ? Number(value.size) : Number.NaN;
			return Number.isFinite(size) ? bytes(size) : 'bytes';
		}
		case 'timestamp':
			return String(value)
				.replace('T', ' ')
				.replace(/(\+00:00|Z)$/, ' UTC');
		case 'duration':
			return `${String(value)} s`;
		case 'json':
		case 'other':
			return clip(json(value), chars);
		default:
			return typeof value === 'object' ? json(value) : String(value);
	}
}

/** Whether a page's cell holds more than it shows: a text past `chars`. */
export const cellIsCut = (
	column: Pick<ColumnView, 'kind'>,
	value: unknown,
	chars: number,
): boolean => column.kind === 'text' && String(value ?? '').length > chars;

/** One cell of a row's detail: its text, null for a null cell, and what of the value the text leaves out, null when it is
 *  whole. */
export interface CellDetail {
	text: string | null;
	cut: string | null;
}

/** One cell as a row's detail shows it (`cellText` at {@link DETAIL_CHARS}), saying what was cut. */
export function cellDetail(
	column: Pick<ColumnView, 'kind' | 'dim'>,
	value: unknown,
	unread: boolean,
): CellDetail {
	if (unread) return { text: cellText(column, null, DETAIL_CHARS, true), cut: 'not read here' };
	if (value === null || value === undefined) return { text: null, cut: null };
	const text = cellText(column, value, DETAIL_CHARS);
	const items = Array.isArray(value) ? value.length : 0;
	let cut: string | null = null;
	if (column.kind === 'vector')
		cut = items > VECTOR_HEAD ? `the first ${VECTOR_HEAD} of ${items} values` : null;
	else if (text.length > DETAIL_CHARS)
		cut = `the first ${DETAIL_CHARS.toLocaleString('en')} characters`;
	else if (column.kind === 'json' && items >= LIST_ITEMS)
		cut = `the first ${LIST_ITEMS} items, the most a read takes`;
	return { text, cut };
}

/** Whether a kind is right-aligned in a table, as numbers are. */
export const numeric = (kind: ColumnView['kind']): boolean =>
	kind === 'integer' || kind === 'float' || kind === 'decimal';
