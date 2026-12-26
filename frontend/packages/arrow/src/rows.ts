/**
 * A data answer as the browser reads it: the Arrow IPC stream(s) a service wrote from the table it read
 * (`docs/design/data-path.md` §5), decoded with arrow-js and kept as columns.
 *
 * The bytes are decoded by the page's store (`./store.ts`), the one place that reads Arrow IPC; this module reads the
 * columns of what it decoded. What an answer is about rides in the schema's metadata, a JSON value where the door
 * says so.
 *
 * A panel reads the columns it needs ({@link Rows.texts}, {@link Rows.numbers}, {@link Rows.column}); a
 * panel that lists rows as DOM reads the cells it shows ({@link Rows.cells}) or builds one object for each row
 * ({@link Rows.row}).
 *
 * A cell is read as plain JavaScript by its column's type, from the column's own buffers wherever arrow-js's value of it
 * loses something ({@link valuesOf}).
 */
import {
	type Data,
	DataType,
	DateUnit,
	Field,
	makeVector,
	Precision,
	Table,
	TimeUnit,
	type Vector,
} from 'apache-arrow';

/** A search or browse result row as a list builds it from the answer's columns ({@link Rows}): each column's
 *  value, a null cell left out. Only the ranking signals the service adds are named; every other column is the
 *  corpus's, read through its dataset's view. */
export type Row = {
	/** A fused ordering's score (search's reciprocal-rank fusion: an `all` search, or one across several
	 *  datasets): the one relevance comparable across its legs, which each row's own `_score` or `_distance` is
	 *  not. */
	_rrf?: number;
	_score?: number;
	_distance?: number;
	_relevance_score?: number;
} & Record<string, unknown>;

/** How a column's cell is read: by its row's place in the answer. */
export type Cell = (row: number) => unknown;

/** How many of a time unit make one second. */
const PER_SECOND: Record<TimeUnit, bigint> = {
	[TimeUnit.SECOND]: 1n,
	[TimeUnit.MILLISECOND]: 1_000n,
	[TimeUnit.MICROSECOND]: 1_000_000n,
	[TimeUnit.NANOSECOND]: 1_000_000_000n,
};

const two = (n: number): string => String(n).padStart(2, '0');

/** `count` units of time as whole seconds and the billionths of one past them. */
function secondsOf(count: bigint, unit: TimeUnit): [number, number] {
	const per = PER_SECOND[unit];
	const rest = ((count % per) + per) % per;
	return [Number((count - rest) / per), Number((rest * PER_SECOND[TimeUnit.NANOSECOND]) / per)];
}

/** Billionths of a second as the fraction a clock writes after its seconds: three, six or nine digits, as few as hold
 *  them, and none when there are none (how Lance casts a time to text). */
const fraction = (nanos: number): string =>
	nanos === 0
		? ''
		: `.${String(nanos)
				.padStart(9, '0')
				.replace(/(?:000){1,2}$/, '')}`;

/** A time of day, `count` units past midnight, as `hh:mm:ss` and its {@link fraction}. */
function timeText(count: bigint, unit: TimeUnit): string {
	const [seconds, nanos] = secondsOf(count, unit);
	const minutes = Math.floor(seconds / 60);
	return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}:${two(seconds % 60)}${fraction(nanos)}`;
}

/** The moment `millis` past the epoch as ISO 8601 text to the millisecond, null past the years a JavaScript date holds. */
function isoOf(millis: number): string | null {
	const at = new Date(millis);
	return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** An instant, `count` units past the epoch, as ISO 8601 text with its {@link fraction}, its offset written where the
 *  column names a time zone (the instant is written in UTC); its count where no date holds it. */
function timestampText(count: bigint, unit: TimeUnit, zoned: boolean): string {
	const [seconds, nanos] = secondsOf(count, unit);
	const at = isoOf(seconds * 1000);
	return at === null
		? String(count)
		: `${at.slice(0, -'.000Z'.length)}${fraction(nanos)}${zoned ? '+00:00' : ''}`;
}

/** The integer that 32-bit words hold in two's complement, the lowest first: a decimal's unscaled value. Read here and not
 *  by the text arrow-js writes of it, which looks at the lowest 128 bits alone (21.2.0, `src/util/bn.ts`). */
const integerOf = (words: Uint32Array): bigint =>
	BigInt.asIntN(
		32 * words.length,
		words.reduceRight((high, word) => (high << 32n) | BigInt(word), 0n),
	);

/** A decimal's unscaled value as its digits, their point placed by `scale`: `-1234` at 2 is `-12.34`, 12 at -2 is `1200`. */
function decimalText(unscaled: bigint, scale: number): string {
	if (scale <= 0) return String(unscaled * 10n ** BigInt(-scale));
	const digits = String(unscaled < 0n ? -unscaled : unscaled).padStart(scale + 1, '0');
	return `${unscaled < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** A length of time, `count` units, in seconds: a `number` where that writes every digit of it, else the digits as text
 *  ({@link whole}). */
function secondsHeld(count: bigint, unit: TimeUnit): number | string {
	const digits = decimalText(count, String(PER_SECOND[unit]).length - 1);
	const text = digits.includes('.') ? digits.replace(/\.?0+$/, '') : digits;
	const seconds = Number(text);
	return String(seconds) === text ? seconds : text;
}

/** A value of a narrower float (held as the float64 arrow-js reads it as) as the shortest number `narrowed` to the same
 *  value: `0.13`, not the float64 digits of its nearest float32, `0.12999999523162842`. */
function shortest(value: number, narrowed: (n: number) => number): number {
	if (!Number.isFinite(value)) return value;
	for (let digits = 1; digits < 9; digits++) {
		const short = Number(value.toPrecision(digits));
		if (narrowed(short) === value) return short;
	}
	return Number(value.toPrecision(9));
}

const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The metadata key a field is told by to be more than what it is stored as (Arrow's columnar format, § Extension Types). */
const EXTENSION = 'ARROW:extension:name';

/** The extension types a table may hold whose stored value says less than the type does, each read from it: Arrow's own
 *  (its Canonical Extension Types) and Lance's `bfloat16`, the upper half of a float32. Any other is read as what it is
 *  stored as, as the format asks of a reader that does not know one. */
const EXTENSIONS = new Map<string | undefined, (stored: unknown) => unknown>([
	[
		'arrow.uuid',
		(stored) => hex(stored as Uint8Array).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'),
	],
	['arrow.bool8', (stored) => stored !== 0],
	[
		'lance.bfloat16',
		(stored) => {
			const [low = 0, high = 0] = stored as Uint8Array;
			return new DataView(new Uint8Array([0, 0, low, high]).buffer).getFloat32(0, true);
		},
	],
]);

/** The items of a list from place `start` to before `end`, each read by `item`. */
const itemsOf = (start: unknown, end: unknown, item: Cell): unknown[] => {
	const first = Number(start);
	return Array.from({ length: Number(end) - first }, (_, i) => item(first + i));
};

/** A 64-bit integer as a `number` where it is a safe one (every row id and key a table names is, in practice: Lance's row
 *  ids are below 2^53), and as its exact decimal text past that, since a `number` would lose its digits and JSON cannot
 *  carry a `BigInt`; any other value as it is. */
export const whole = (value: unknown): unknown => {
	if (typeof value !== 'bigint') return value;
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : String(value);
};

/**
 * How the values of `data`, one batch of the column (or of the member of one) `field` names, are read as plain
 * JavaScript, a null as null.
 *
 * A list is an array, a struct or a map an object, bytes as they are. A decimal is its digits with their point
 * (`12.34`), a duration its seconds (`1.5`, as text where a `number` would lose a digit), a time of day `hh:mm:ss[.fff[fff[fff]]]`, a timestamp ISO 8601 text
 * (`2024-01-02T03:04:05.123456`), a date `YYYY-MM-DD`; a dictionary's value and a union's are read by their own types.
 */
function valuesOf(data: Data, field: Field): Cell {
	const read = present(data, field);
	return (row) => (data.getValid(row) ? read(row) : null);
}

/** {@link valuesOf} a row that is not null. */
function present(data: Data, field: Field): Cell {
	const type: DataType = data.type;
	const stored = makeVector(data);
	const known = EXTENSIONS.get(field.metadata.get(EXTENSION));
	if (known !== undefined) return (row) => known(stored.get(row));

	/** The batch's values as the integers they are, where arrow-js reads one as something else. */
	const counts = data.values as BigInt64Array | Int32Array;
	const count = (row: number): bigint => BigInt(counts[row] ?? 0);
	const offsets = data.valueOffsets as ArrayLike<unknown> | undefined;
	const members = (): Cell[] =>
		(type.children as Field[]).map((child, i) => valuesOf(data.children[i]!, child));

	if (DataType.isDecimal(type)) {
		const words = data.values as Uint32Array;
		const wide = data.stride;
		return (row) =>
			decimalText(integerOf(words.subarray(row * wide, (row + 1) * wide)), type.scale);
	}
	if (DataType.isTimestamp(type))
		return (row) => timestampText(count(row), type.unit, Boolean(type.timezone));
	if (DataType.isTime(type)) return (row) => timeText(count(row), type.unit);
	if (DataType.isDate(type)) {
		const unit = type.unit === DateUnit.DAY ? 86_400_000 : 1;
		return (row) => {
			const at = isoOf(Number(counts[row]) * unit);
			return at === null ? String(counts[row]) : at.slice(0, at.indexOf('T'));
		};
	}
	if (DataType.isDuration(type)) return (row) => secondsHeld(count(row), type.unit);
	if (DataType.isFloat(type) && type.precision !== Precision.DOUBLE) {
		const narrowed = type.precision === Precision.SINGLE ? Math.fround : Math.f16round;
		return (row) => shortest(Number(stored.get(row)), narrowed);
	}
	if (DataType.isDictionary(type)) {
		const named = new Field(field.name, type.dictionary as DataType, true, field.metadata);
		const words = columnOf(data.dictionary, named);
		return (row) => words(Number(counts[row]));
	}
	if (DataType.isUnion(type)) {
		const { typeIdToChildIndex } = type as DataType & {
			typeIdToChildIndex: Record<number, number>;
		};
		const typeIds = data.typeIds as Int8Array;
		const of = members();
		return (row) =>
			of[typeIdToChildIndex[typeIds[row]!]!]!(
				DataType.isDenseUnion(type) ? Number(offsets?.[row]) : row,
			);
	}
	if (DataType.isStruct(type)) {
		const of = members();
		const names = type.children.map((child) => child.name);
		return (row) => Object.fromEntries(names.map((name, i) => [name, of[i]!(row)]));
	}
	if (DataType.isMap(type)) {
		// Its entries are one child, a struct of a key and a value.
		const entries = data.children[0]!;
		const [key, value] = (entries.type as DataType).children.map((child: Field, i: number) =>
			valuesOf(entries.children[i]!, child),
		) as [Cell, Cell];
		const entry: Cell = (row) => [String(key(row)), value(row)];
		return (row) =>
			Object.fromEntries(itemsOf(offsets?.[row], offsets?.[row + 1], entry) as [string, unknown][]);
	}
	if (DataType.isList(type) || DataType.isLargeList(type)) {
		const [item] = members() as [Cell];
		return (row) => itemsOf(offsets?.[row], offsets?.[row + 1], item);
	}
	if (DataType.isFixedSizeList(type)) {
		const [item] = members() as [Cell];
		return (row) => itemsOf(row * type.listSize, (row + 1) * type.listSize, item);
	}
	return (row) => whole(stored.get(row));
}

/** How a column's cells are read, by a row's place among all its batches; null everywhere for a column there is not. */
function columnOf(vector: Vector | null | undefined, field: Field): Cell {
	const batches = (vector?.data ?? []).map((data) => ({
		length: data.length,
		read: valuesOf(data, field),
	}));
	return (row) => {
		let at = row;
		for (const { length, read } of batches) {
			if (at < length) return read(at);
			at -= length;
		}
		return null;
	};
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
	#cells = new Map<number, Cell>();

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

	/** How the cells of the column at place `at` are read as plain JavaScript ({@link valuesOf}): an answer may name two
	 *  columns alike, and its places tell them apart. */
	cellsAt(at: number): Cell {
		const held = this.#cells.get(at);
		if (held) return held;
		const field = this.table.schema.fields[at];
		const cells: Cell = field ? columnOf(this.table.getChildAt(at), field) : () => null;
		this.#cells.set(at, cells);
		return cells;
	}

	/** How the cells of the column `name` are read ({@link cellsAt}); every one null for a column the answer lacks. */
	cells(name: string): Cell {
		return this.cellsAt(this.table.schema.fields.findIndex((f) => f.name === name));
	}

	/** One cell as plain JavaScript ({@link cells}); null for a null cell or a column the answer lacks. */
	value(name: string, index: number): unknown {
		return this.cells(name)(index);
	}

	/** A column as text, one per row (a number written as its digits); null for a null cell, and every row null for a
	 *  column the answer lacks. */
	texts(name: string): (string | null)[] {
		const cell = this.cells(name);
		return Array.from({ length: this.length }, (_, i) => {
			const value = cell(i);
			return value === null || value === undefined ? null : String(value);
		});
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
		this.table.schema.fields.forEach((field, at) => {
			const value = this.cellsAt(at)(index);
			if (value !== null && value !== undefined) out[field.name] = value;
		});
		this.#rows.set(index, out);
		return out;
	}

	/** Every row as an object ({@link row}), for a list that shows them all. */
	objects(): Row[] {
		return Array.from({ length: this.length }, (_, i) => this.row(i));
	}
}
