/**
 * A data answer as the browser reads it: the Arrow IPC stream(s) a service wrote from the table it read
 * (`docs/design/data-path.md` §5), decoded with arrow-js and kept as columns.
 *
 * An answer of several tables is consecutive IPC streams in one body, each named by its schema's `part`
 * ({@link readParts} splits them; `tableFromIPC` reads only the first). What an answer is about rides in
 * the schema's metadata, a JSON value where the door says so.
 *
 * A panel reads the columns it needs ({@link Rows.texts}, {@link Rows.numbers}, {@link Rows.column}); a
 * panel that lists rows as DOM builds one object for each row it shows ({@link Rows.row}).
 */
import {
	type Data,
	DataType,
	makeVector,
	Message,
	Precision,
	Table,
	tableFromIPC,
	TimeUnit,
	type Vector,
} from 'apache-arrow';

import type { Row } from './descriptor';

/** The schema-metadata key naming a part of a several-table answer. */
const PART_KEY = 'part';

const isVector = (value: object): value is Vector =>
	'type' in value && 'data' in value && typeof (value as Vector).toArray === 'function';

const hasToJSON = (value: object): value is { toJSON(): Record<string, unknown> } =>
	typeof (value as { toJSON?: unknown }).toJSON === 'function';

/** How many of a time unit make one second. */
const PER_SECOND: Record<TimeUnit, number> = {
	[TimeUnit.SECOND]: 1,
	[TimeUnit.MILLISECOND]: 1e3,
	[TimeUnit.MICROSECOND]: 1e6,
	[TimeUnit.NANOSECOND]: 1e9,
};

const two = (n: number): string => String(n).padStart(2, '0');

/** Microseconds as the fraction a clock writes after its seconds: `.ffffff`, none when there are none. */
const fraction = (micros: number): string =>
	micros === 0 ? '' : `.${String(micros).padStart(6, '0')}`;

/** A decimal's unscaled digits (as arrow-js reads a decimal: its integer value) with its point placed by `scale`. */
function decimalText(unscaled: string, scale: number): string {
	const negative = unscaled.startsWith('-');
	const digits = negative ? unscaled.slice(1) : unscaled;
	if (scale <= 0) return `${unscaled}${'0'.repeat(-scale)}`;
	const padded = digits.padStart(scale + 1, '0');
	return `${negative ? '-' : ''}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/** A time of day, `count` units past midnight, as `hh:mm:ss[.ffffff]`. */
function timeText(count: bigint | number, unit: TimeUnit): string {
	const micros = (BigInt(count) * 1_000_000n) / BigInt(PER_SECOND[unit]);
	const seconds = Number(micros / 1_000_000n);
	const hours = Math.floor(seconds / 3600);
	return `${two(hours)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}${fraction(Number(micros % 1_000_000n))}`;
}

/** An instant, as arrow-js reads a timestamp (milliseconds since the epoch, with their fraction), as ISO 8601 text to
 *  the microsecond, its offset written where the column names a time zone (the instant is written in UTC). */
function timestampText(millis: number, zoned: boolean): string {
	const seconds = Math.floor(millis / 1000);
	const micros = Math.min(999_999, Math.round((millis - seconds * 1000) * 1000));
	const at = new Date(seconds * 1000).toISOString().slice(0, 19);
	return `${at}${fraction(micros)}${zoned ? '+00:00' : ''}`;
}

/** A float32 value (held as the float64 arrow-js reads it as) as the shortest number that reads back as the same
 *  float32: `0.13`, not the float64 digits of its nearest float32, `0.12999999523162842`. */
function single(value: number): number {
	if (!Number.isFinite(value)) return value;
	for (let digits = 1; digits < 9; digits++) {
		const shortest = Number(value.toPrecision(digits));
		if (Math.fround(shortest) === value) return shortest;
	}
	return Number(value.toPrecision(9));
}

/**
 * One Arrow value as plain JavaScript: a list as an array, a struct or a map as an object (its null
 * members left out, as a null cell is), bytes as they are. A 64-bit integer is a `number` where it is a
 * safe integer (every row id and key a table names is, in practice: Lance's row ids are below 2^53), and
 * its exact decimal text past that, since a `number` would lose its digits and JSON cannot carry a `BigInt`.
 *
 * Where `type` (the value's column's) is given, a value arrow-js reads as a count of units is written as what it
 * counts, and a float32 as its shortest digits ({@link single}): a decimal as its digits with their point (`12.34`), a duration as seconds (`1.5`), a time of day as
 * `hh:mm:ss[.ffffff]`, a timestamp as ISO 8601 text (`2024-01-02T03:04:05.123456`), a date as `YYYY-MM-DD`; a list's
 * items and a struct's members by their own types.
 */
function plainValue(value: unknown, type?: DataType): unknown {
	if (value === null || value === undefined) return null;
	if (type !== undefined) {
		if (DataType.isFloat(type) && type.precision === Precision.SINGLE) return single(Number(value));
		if (DataType.isDecimal(type)) return decimalText(String(value), type.scale);
		if (DataType.isDuration(type)) return Number(value as bigint | number) / PER_SECOND[type.unit];
		if (DataType.isTime(type)) return timeText(value as bigint | number, type.unit);
		if (DataType.isTimestamp(type)) return timestampText(Number(value), Boolean(type.timezone));
		if (DataType.isDate(type)) return new Date(Number(value)).toISOString().slice(0, 10);
	}
	if (typeof value === 'bigint') {
		const n = Number(value);
		return Number.isSafeInteger(n) ? n : value.toString();
	}
	if (typeof value !== 'object' || value instanceof Uint8Array) return value;
	if (isVector(value)) {
		const item =
			DataType.isList(type) || DataType.isFixedSizeList(type) ? type.children[0]?.type : undefined;
		return Array.from(value, (member) => plainValue(member, item));
	}
	if (hasToJSON(value)) {
		const members = DataType.isStruct(type)
			? new Map(type.children.map((f) => [f.name, f.type]))
			: null;
		const out: Record<string, unknown> = {};
		for (const [key, member] of Object.entries(value.toJSON())) {
			const plain = plainValue(member, members?.get(key));
			if (plain !== null) out[key] = plain;
		}
		return out;
	}
	return value;
}

/** The chunk of `vector` that holds row `index`, and the row's place in it. */
function chunkAt(vector: Vector, index: number): [Data, number] | null {
	let at = index;
	for (const data of vector.data) {
		if (at < data.length) return [data, at];
		at -= data.length;
	}
	return null;
}

/** The value a union's row holds, with the type of the member it is in (each row of a union is one member's). */
function unionMember(data: Data, index: number): [unknown, DataType] {
	const type = data.type as DataType & { typeIdToChildIndex: Record<number, number> };
	const typeIds = data.typeIds as Int8Array;
	const child = data.children[type.typeIdToChildIndex[typeIds[index] ?? 0] ?? 0];
	if (child === undefined) return [null, type];
	const at = DataType.isDenseUnion(type) ? ((data.valueOffsets as Int32Array)[index] ?? 0) : index;
	const member = makeVector(child);
	return DataType.isUnion(child.type) ? unionMember(child, at) : [member.get(at), child.type];
}

/** One cell of `vector` as plain JavaScript, written by its column's type ({@link plainValue}); a union's cell by the
 *  type of the member it holds (hits fused from corpora that type a column apart). */
export function cellValue(vector: Vector | null | undefined, index: number): unknown {
	if (!vector) return null;
	if (DataType.isUnion(vector.type)) {
		const found = chunkAt(vector, index);
		if (found === null) return null;
		const [value, type] = unionMember(...found);
		return plainValue(value, type);
	}
	return plainValue(vector.get(index), vector.type);
}

/** A number from one Arrow value: a `BigInt` converted (the caller's rows are below 2^53), NaN for a null. */
function numberOf(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'bigint') return Number(value);
	if (typeof value === 'boolean') return value ? 1 : 0;
	return Number.NaN;
}

/** One table of an answer: its columns as arrow-js holds them, and its metadata. */
export class Rows {
	readonly table: Table;
	#rows = new Map<number, Row>();

	constructor(table: Table) {
		this.table = table;
	}

	/** An answer that holds no row and no column. */
	static empty(): Rows {
		return new Rows(new Table());
	}

	get length(): number {
		return this.table.numRows;
	}

	/** The columns' names, in the answer's order. */
	get names(): string[] {
		return this.table.schema.fields.map((f) => f.name);
	}

	has(name: string): boolean {
		return this.table.schema.fields.some((f) => f.name === name);
	}

	/** One column as arrow-js holds it, or null when the answer has none by that name. */
	column(name: string): Vector | null {
		return this.has(name) ? this.table.getChild(name) : null;
	}

	/** One metadata value, or null where the answer carries none. */
	meta(key: string): string | null {
		return this.table.schema.metadata.get(key) ?? null;
	}

	/** One metadata value the door writes as JSON, parsed; null where the answer carries none. */
	metaJson(key: string): unknown {
		const raw = this.meta(key);
		return raw === null ? null : (JSON.parse(raw) as unknown);
	}

	/** One cell as plain JavaScript ({@link cellValue}); null for a null cell or a column the answer lacks. */
	value(name: string, index: number): unknown {
		return cellValue(this.column(name), index);
	}

	/** A column as text, one per row (a number or a `BigInt` written as its digits); null for a null cell, and
	 *  every row null for a column the answer lacks. */
	texts(name: string): (string | null)[] {
		const column = this.column(name);
		const out: (string | null)[] = Array.from({ length: this.length }, () => null);
		if (!column) return out;
		for (let i = 0; i < out.length; i++) {
			const value: unknown = column.get(i);
			out[i] = value === null || value === undefined ? null : String(value);
		}
		return out;
	}

	/** A numeric column as float64, one per row; NaN for a null cell, and for every row of a column the
	 *  answer lacks. A 64-bit integer is converted, exact below 2^53. */
	numbers(name: string): Float64Array {
		const column = this.column(name);
		const out = new Float64Array(this.length).fill(Number.NaN);
		if (!column) return out;
		for (let i = 0; i < out.length; i++) out[i] = numberOf(column.get(i));
		return out;
	}

	/** The row at `index` as one object, for a list that shows it: each column's value as plain JavaScript, a
	 *  null cell left out. The same object for the same row, so a list can tell the row it opened. */
	row(index: number): Row {
		const held = this.#rows.get(index);
		if (held) return held;
		const out: Row = {};
		for (const field of this.table.schema.fields) {
			const value = cellValue(this.table.getChild(field.name), index);
			if (value !== null) out[field.name] = value;
		}
		this.#rows.set(index, out);
		return out;
	}

	/** Every row as an object ({@link row}), for a list that shows them all. */
	objects(): Row[] {
		return Array.from({ length: this.length }, (_, i) => this.row(i));
	}
}

/** The length prefix that marks an IPC message (and, followed by a zero length, the end of a stream). */
const CONTINUATION = -1;

/**
 * The body's IPC streams, each its own bytes, split at each stream's end-of-stream marker (the Arrow columnar format's
 * IPC streaming format: each message a continuation marker, its metadata's length, its metadata and its body; a stream
 * ends with a continuation marker and a zero length).
 *
 * Split here rather than read with `RecordBatchReader.readAll`: on arrow-js 21.2.0 a stream that holds no record
 * batch (a part with no rows, as pyarrow writes an empty table) is read as one with the stream after it, which then
 * answers under the wrong part or not at all (measured 2026-12-05).
 */
function streamsOf(bytes: Uint8Array): Uint8Array[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const streams: Uint8Array[] = [];
	let start = 0;
	let at = 0;
	while (at + 4 <= bytes.length) {
		let length = view.getInt32(at, true);
		let metadataAt = at + 4;
		if (length === CONTINUATION) {
			if (at + 8 > bytes.length) break;
			length = view.getInt32(at + 4, true);
			metadataAt = at + 8;
		}
		if (length === 0) {
			at = metadataAt;
			streams.push(bytes.subarray(start, at));
			start = at;
			continue;
		}
		const message = Message.decode(bytes.subarray(metadataAt, metadataAt + length));
		at = metadataAt + length + Number(message.bodyLength);
	}
	if (start < bytes.length) streams.push(bytes.subarray(start));
	return streams;
}

/** Every part of an answer, by its schema's `part` (an answer of one table, which names none, is the part `''`). */
export function readParts(bytes: Uint8Array): Map<string, Rows> {
	const parts = new Map<string, Rows>();
	for (const stream of streamsOf(bytes)) {
		const table = tableFromIPC(stream);
		parts.set(table.schema.metadata.get(PART_KEY) ?? '', new Rows(table));
	}
	return parts;
}

/** The answer's one table (its first, where it holds several), or an empty one for an empty body. */
export function readRows(bytes: Uint8Array): Rows {
	const [first] = streamsOf(bytes);
	return first === undefined ? Rows.empty() : new Rows(tableFromIPC(first));
}
