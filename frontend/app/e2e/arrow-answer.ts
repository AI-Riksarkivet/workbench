// A data answer as the viewer and search write it (`docs/design/data-path.md` §5): one Arrow IPC stream per table,
// consecutive in one body, each named by its schema's `part`, what it is about in its metadata. The stand-in services
// build their answers here, and a spec that changes a stand-in's answer reads it and writes it back here, keeping each
// column's own type.
import {
	Binary,
	Bool,
	type DataType,
	Field,
	Float64,
	Int64,
	Schema,
	Table,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import { ArrowStore } from '@workbench/explorer-api/store';

/** A cell's Arrow type where its column names none: text, a 64-bit integer for a `BigInt`, a float64 for a number, a
 *  boolean, bytes, and JSON text for anything nested (as a table holding a JSON column answers it). */
function typeOf(value: unknown): DataType {
	if (typeof value === 'bigint') return new Int64();
	if (typeof value === 'number') return new Float64();
	if (typeof value === 'boolean') return new Bool();
	if (value instanceof Uint8Array) return new Binary();
	return new Utf8();
}

const isNested = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && !(value instanceof Uint8Array);

/**
 * `rows` as one table: its columns `columns` (or every key the rows hold, in order), each of the type `types` names or
 * the one its first value implies ({@link typeOf}); `metadata` on its schema. A nested value in a text column is its
 * JSON text.
 */
export function tableOf(
	rows: readonly Record<string, unknown>[],
	{
		columns,
		types = {},
		metadata = {},
	}: {
		columns?: readonly string[];
		types?: Record<string, DataType>;
		metadata?: Record<string, string>;
	} = {},
): Table {
	const names = columns ?? [...new Set(rows.flatMap((row) => Object.keys(row)))];
	const meta = new Map(Object.entries(metadata));
	if (names.length === 0) return new Table(new Schema([], meta));
	const vectors = Object.fromEntries(
		names.map((name) => {
			const first = rows.find((row) => row[name] !== null && row[name] !== undefined)?.[name];
			const type = types[name] ?? typeOf(first);
			const values = rows.map((row) => {
				const value = row[name];
				if (value === undefined) return null;
				return type instanceof Utf8 && isNested(value) ? JSON.stringify(value) : value;
			});
			return [name, vectorFromArray(values, type)];
		}),
	);
	const table = new Table(vectors);
	for (const [key, value] of meta) table.schema.metadata.set(key, value);
	return table;
}

/** A table named as the part `name` of a several-table answer. */
export function part(table: Table, name: string): Table {
	table.schema.metadata.set('part', name);
	return table;
}

/** The answer's body: each table one IPC stream, in order. */
export function answerBytes(...tables: Table[]): Uint8Array {
	const streams = tables.map((table) => tableToIPC(table, 'stream'));
	const body = new Uint8Array(streams.reduce((n, s) => n + s.length, 0));
	let at = 0;
	for (const stream of streams) {
		body.set(stream, at);
		at += stream.length;
	}
	return body;
}

/** An answer's tables, in order, each with its own schema and metadata, read as the app reads them. */
export function tablesOf(bytes: Uint8Array): Table[] {
	return [...new ArrowStore().admit('answer', '', null, bytes).parts.values()].map(
		(rows) => rows.table,
	);
}

/** A table's rows as arrow-js reads each cell (a 64-bit integer a `BigInt`), every column present. */
export function rowsOf(table: Table): Record<string, unknown>[] {
	const names = table.schema.fields.map((f) => f.name);
	return Array.from({ length: table.numRows }, (_, i) =>
		Object.fromEntries(names.map((name) => [name, table.getChild(name)?.get(i) ?? null])),
	);
}

/** `rows` written back as `like`'s table: the same columns, each of its own type, and the same metadata. A column the
 *  rows hold beyond `like`'s is typed by its values. */
export function likeTable(like: Table, rows: readonly Record<string, unknown>[]): Table {
	const types = Object.fromEntries(like.schema.fields.map((f: Field) => [f.name, f.type]));
	const columns = [
		...like.schema.fields.map((f) => f.name),
		...[...new Set(rows.flatMap((row) => Object.keys(row)))].filter((name) => !(name in types)),
	];
	return tableOf(rows, { columns, types, metadata: Object.fromEntries(like.schema.metadata) });
}
