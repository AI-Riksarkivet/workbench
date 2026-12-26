/**
 * A plain table's cell as text, written in the browser from the cell's value and its column's kind: the
 * viewer answers each column with the type Lance read it as (`docs/design/data-path.md` §5), which
 * `Rows.cells` reads as plain JavaScript by that type (a decimal as its digits, a duration as seconds, a time
 * or a timestamp as ISO text); text arrives already cut at the read to one character past
 * {@link PAGE_CHARS} (a page) or {@link DETAIL_CHARS} (a row's detail), a list to one item past {@link LIST_ITEMS}, a
 * blob as its size. A column the answer did not read (its `unread`) arrives as nulls, which say nothing of what its cells
 * hold. Pure, so the table and the row panel write a cell the same way.
 */
import { lengthText, momentText } from '@workbench/explorer-api/descriptor';
import type { ColumnView, PlainPage } from '#lib/api/datasets.api.ts';
import type { Cut } from '#lib/dock/panel-footer.ts';
import { typeText } from '#lib/schema/words.ts';

/** How many characters of a text or JSON cell a page shows; the viewer reads one more, so a longer cell
 *  says it was cut (`viewer.services.plain_rows.PAGE_CHARS`). */
export const PAGE_CHARS = 240;
/** How many a row's detail shows (`viewer.services.plain_rows.DETAIL_CHARS`). */
export const DETAIL_CHARS = 65536;
/** How many items of a list a cell shows; the viewer reads one more, as of a text
 *  (`viewer.services.plain_rows.LIST_ITEMS`). */
const LIST_ITEMS = 50;
/** How many of a vector's values a cell shows. */
const VECTOR_HEAD = 6;

/** A byte count a person reads. */
function bytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

/** A blob cell's bytes, which the viewer answers it as; null where its row does not say: a file its table only links to,
 *  whose size the file alone tells. */
export function blobSize(cell: unknown): number | null {
	const size = typeof cell === 'object' && cell !== null && 'size' in cell ? cell.size : null;
	return size === null || size === undefined ? null : Number(size);
}

/** A blob as a cell shows it. */
export const blobText = (size: number | null): string =>
	size === null ? 'linked file' : bytes(size);

const clip = (text: string, chars: number): string =>
	text.length > chars ? `${text.slice(0, chars)}…` : text;

/** JSON text of a plain value; what JSON has no word for (bytes, a NaN, an infinity) in the words a cell of its own says. */
const json = (value: unknown): string =>
	JSON.stringify(value, (_key, member: unknown) => {
		if (member instanceof Uint8Array) return bytes(member.length);
		return typeof member === 'number' && !Number.isFinite(member) ? String(member) : member;
	});

/** Whether `value` is a list of more items than a cell shows. */
const isLong = (value: unknown): value is unknown[] =>
	Array.isArray(value) && value.length > LIST_ITEMS;

/** {@link json} of a value a table lists, a long list saying that it goes on. */
const listed = (value: unknown): string =>
	isLong(value) ? `${json(value.slice(0, LIST_ITEMS)).slice(0, -1)},…]` : json(value);

/** A number as a vector's head writes it. */
const headValue = (n: unknown): string => (typeof n === 'number' ? n.toFixed(3) : String(n));

/** One cell as text: `value` as `Rows.cells` reads it, `chars` the characters its answer cut text to. */
export function cellText(column: Pick<ColumnView, 'kind'>, value: unknown, chars: number): string {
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
		case 'blob':
			return blobText(blobSize(value));
		case 'timestamp':
			return momentText(String(value));
		case 'duration':
			return lengthText(String(value));
		case 'json':
		case 'other':
			// A JSON column's cell is its own text already.
			return clip(typeof value === 'string' ? value : listed(value), chars);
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
	column: Pick<ColumnView, 'kind'>,
	value: unknown,
	unread: boolean,
): CellDetail {
	if (unread) return { text: 'not read here', cut: null };
	if (value === null || value === undefined) return { text: null, cut: null };
	const text = cellText(column, value, DETAIL_CHARS);
	const items = Array.isArray(value) ? value.length : 0;
	let cut: string | null = null;
	if (column.kind === 'vector')
		cut = items > VECTOR_HEAD ? `the first ${VECTOR_HEAD} of ${items} values` : null;
	else if (text.length > DETAIL_CHARS)
		cut = `the first ${DETAIL_CHARS.toLocaleString('en')} characters`;
	else if (isLong(value)) cut = `the first ${LIST_ITEMS} items`;
	return { text, cut };
}

/** What Lance reads no column by (`viewer.services.plain_rows`, `_readable`). */
const UNREADABLE = 'Lance reads no column whose name holds a backtick';
const isUnreadable = (name: string): boolean => name.includes('`');

/** The columns `page` left out, as its footer says it: those whose values are too large to list together, and those Lance
 *  reads none of; null for none. What no page lists is not one of them: a vector's numbers, and the bytes of a plain
 *  binary column. */
export function leftOut(page: {
	columns: readonly Pick<ColumnView, 'name' | 'kind'>[];
	unread: PlainPage['unread'];
}): Cut | null {
	const out = page.columns.filter((c) => page.unread.has(c.name));
	const never = out.filter((c) => isUnreadable(c.name)).map((c) => c.name);
	const large = out
		.filter((c) => c.kind !== 'vector' && c.kind !== 'binary' && !isUnreadable(c.name))
		.map((c) => c.name);
	if (never.length + large.length === 0) return null;
	const told = [
		large.length > 0
			? `The values of ${large.join(', ')} are too large to list together. Open a row to see its own.`
			: '',
		never.length > 0 ? `${UNREADABLE}: ${never.join(', ')}.` : '',
	];
	return {
		text: `${[...large, ...never].join(', ')} left out`,
		detail: told.filter((line) => line !== '').join(' '),
	};
}

/** Why a cell of `column` is not in the page, whose rows can each be opened (`opens`) or not. */
export function unreadWhy(
	{ name, kind }: Pick<ColumnView, 'name' | 'kind'>,
	opens: boolean,
): string {
	if (isUnreadable(name)) return UNREADABLE;
	if (kind === 'binary') return 'The bytes of a binary column are not read here';
	return opens ? 'Not read in a list. Open the row to see it.' : 'Not read in a list';
}

/** What a column of a kind that has no order holds, in a word; one of any other kind is said by its type. */
const HELD: Partial<Record<ColumnView['kind'], string>> = {
	blob: 'files',
	vector: 'vectors',
	json: 'lists or records',
	binary: 'bytes',
};

/** Why rows cannot be sorted by `column`, one the viewer answers as not sortable. */
export function unsortable({
	name,
	kind,
	arrow_type,
}: Pick<ColumnView, 'name' | 'kind' | 'arrow_type'>): string {
	if (isUnreadable(name)) return UNREADABLE;
	// The one float Lance does not order, whose type names only the two bytes it is stored as.
	const held = kind === 'float' ? 'bfloat16' : kind;
	const values =
		kind === 'other' ? typeText({ arrow_type, is_blob: false, vector_dim: null }) : held;
	return `${name} holds ${HELD[kind] ?? `${values} values`}, which cannot be sorted`;
}

/** Whether a kind is right-aligned in a table, as numbers are. */
export const numeric = (kind: ColumnView['kind']): boolean =>
	kind === 'integer' || kind === 'float' || kind === 'decimal';
