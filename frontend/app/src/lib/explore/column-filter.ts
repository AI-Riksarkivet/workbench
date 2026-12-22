/**
 * What the Filters form adds to a search's WHERE for a column, an operator and the value typed for it, as Lance's SQL
 * reads it (`lance_docs/lance/guide/read_and_write.md` § Filter push-down). A text is looked for with `contains` and
 * `starts_with`, to which `%` and `_` are letters like any other. Lance compares a date or a moment with a literal of
 * its type and refuses plain text (measured on pylance 15.0.0). It has no literal for a time of day, so that column is
 * cast to text, which orders as the times do.
 */
import type { ColumnInfo } from '@workbench/explorer-api';

const NUMBER = /^-?(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/** `name` as a filter names a column, whatever characters or SQL word it holds. */
export const quoted = (name: string): string => `\`${name}\``;

const text = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** A time of day as Lance casts one to text: `hh:mm:ss`, and three decimals unless they are all zero. */
function clockOf(typed: string): string | null {
	const read = CLOCK.exec(typed);
	if (!read) return null;
	const [, minute, second = '00', decimals = ''] = read;
	return `${minute}:${second}${Number(decimals) === 0 ? '' : `.${decimals.padEnd(3, '0')}`}`;
}

/** How each kind but text writes the value typed for it, null where it holds no such value. */
const LITERALS: Record<Exclude<ColumnInfo['type'], 'text'>, (typed: string) => string | null> = {
	number: (typed) => (NUMBER.test(typed) ? typed : null),
	boolean: (typed) => {
		if (/^(true|yes|y|1)$/i.test(typed)) return 'true';
		return /^(false|no|n|0)$/i.test(typed) ? 'false' : null;
	},
	date: (typed) => (DAY.test(typed) ? `date '${typed}'` : null),
	timestamp: (typed) => {
		const [day = '', clock = ''] = typed.split('T');
		const at = clockOf(clock);
		// In UTC, as the results show it: Lance reads a moment with no offset in the column's own time zone.
		return DAY.test(day) && at !== null ? `timestamp '${day} ${at}Z'` : null;
	},
	time: (typed) => {
		const at = clockOf(typed);
		return at === null ? null : text(at);
	},
};

/** The clause that keeps the rows whose `column` meets `op` and the value typed, or null where the column holds no such
 *  value. */
export function clauseOf(column: ColumnInfo, op: string, typed: string): string | null {
	const name = quoted(column.name);
	const value = typed.trim();
	if (value === '') return null;
	if (column.type === 'text') {
		if (op === 'equals') return `${name} = ${text(value)}`;
		return `${op === 'starts' ? 'starts_with' : 'contains'}(${name}, ${text(value)})`;
	}
	const literal = LITERALS[column.type](value);
	if (literal === null) return null;
	return `${column.type === 'time' ? `CAST(${name} AS STRING)` : name} ${op} ${literal}`;
}

/** `written`, a filter as a person wrote it, narrowed by `clause` too. An OR in it is bracketed, since AND binds first
 *  and would narrow only what stands after it. */
export function narrowedBy(written: string, clause: string): string {
	if (written === '') return clause;
	let open = written.replaceAll(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
	for (let before = ''; before !== open;) {
		before = open;
		open = open.replaceAll(/\([^()]*\)/g, '');
	}
	return `${/\bor\b/i.test(open) ? `(${written})` : written} AND ${clause}`;
}
