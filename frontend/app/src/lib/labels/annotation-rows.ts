/**
 * Row projection: from an Arrow table and the pending field edits over it to the flat rows the review UI renders. The
 * functions are pure; `RowProjection` keeps the rows it projected, so a table that only grew, or an edit of one row, is
 * projected for the rows it changed (`projected-rows.svelte.ts` holds it for the controller). No Svelte.
 */
import { DataType, Table, type Data, type Vector } from 'apache-arrow';
import {
	appendedTo,
	readCodes,
	readText,
	textAt,
	type Codes,
	type TextColumn,
} from '@workbench/image/columns';
import { rowsRead } from '@workbench/image/rows-read';
import { rebase, type TimeBase } from '@workbench/timeline/time-base';

/** One annotation row projected into the flat shape the sidebar/list render.
 *  Identity is the engine's ROW INDEX (the engine is index-based); `id` is just
 *  a display field. Overlay edits win over the server table. */
export interface AnnoRow {
	index: number;
	id: string;
	label: string;
	status: string;
	shape: string;
	group: string;
	text: string;
	source: string;
	/** Who last changed the row, by their principal; empty until a change of a person's is saved. */
	reviewer: string;
	confidence: number | null;
	uncertainty: number | null;
	/** Which version of the model made the row (`model_version`), null for a row a person drew. */
	modelVersion: string | null;
	/** Accepted by its model with no person (`auto_accepted`, ADR 0031): the project's automatic acceptance took it. */
	autoAccepted: boolean;
	/** Where the row is in its media's time, as whole units of `timeBase` (`@workbench/timeline/time-base`): a frame or a
	 *  sample. Null on a row with no time. */
	tStart: number | null;
	tEnd: number | null;
	timeBase: TimeBase | null;
	/** The textual facet — set only on a SPAN row (a range into `parentId`'s text). */
	parentId: string;
	charStart: number | null;
	charEnd: number | null;
	/** Vertical position — the transcription lane's FALLBACK reading order for HTR lines. */
	y: number | null;
	/** Per-row attributes as a JSON object of string values (`metadata` column). */
	metadata: string;
	/** The declared reading order, when the row's attributes carry one (`order`) — beats `y`. */
	order: number | null;
}

/** The raw table cell as a string (null when absent). */
export function rawField(t: Table, field: string, i: number): string | null {
	const v = t.getChild(field)?.get(i);
	return v == null ? null : String(v);
}

/** The overlay-aware cell: a pending edit wins over the server value. Overrides are
 *  keyed `${index}:${field}` (the controller's overlay map). */
export function effectiveField(
	t: Table,
	overrides: ReadonlyMap<string, string>,
	field: string,
	i: number,
): string | null {
	const o = overrides.get(`${i}:${field}`);
	if (o != null) return o;
	return rawField(t, field, i);
}

/** The prefix a model's row names its source with (`model:<name>`). */
const MODEL_SOURCE = 'model:';

/** The mark of a label a model's proposal became with no person (ADR 0031), as every surface words it. */
export const ACCEPTED_BY_MODEL = 'accepted by model';

/** What made a model's row, as one line: its model, the model's version and its score ("stand-in-detector ·
 *  stand-in.1 · 0.70"); null for a row no model made. A kept proposal still says it, and a label the model accepted
 *  with no person says so first ("accepted by model · stand-in-detector · stand-in.1 · 0.97"). */
export function provenanceOf(
	row: Pick<AnnoRow, 'source' | 'modelVersion' | 'confidence'> & { autoAccepted?: boolean },
): string | null {
	if (!row.source.startsWith(MODEL_SOURCE)) return null;
	return [
		row.autoAccepted ? ACCEPTED_BY_MODEL : null,
		row.source.slice(MODEL_SOURCE.length),
		row.modelVersion,
		row.confidence === null ? null : row.confidence.toFixed(2),
	]
		.filter((part) => part !== null && part !== '')
		.join(' · ');
}

/** A whole-number cell: an `int64` arrives as a `bigint`, an `int32` as a number. A unit past 2^53 is no frame or
 *  sample any media holds (2^53 samples at 192 kHz is 1,500 years), so a number holds every real one exactly. */
function intField(t: Table, field: string, i: number): number | null {
	const v: unknown = t.getChild(field)?.get(i);
	return typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : null;
}

/** A row's time: its units and their base; with `base`, the media's own, its units as units of that base. A row the
 *  canvas added states its units alone (the annotator stamps the item's base on them), so a row with units and no base
 *  is in `base`, and has no time when there is none. */
export function timeOf(
	t: Table,
	i: number,
	base: TimeBase | null = null,
): { start: number; end: number; base: TimeBase } | null {
	const start = intField(t, 'time_start', i);
	const end = intField(t, 'time_end', i);
	const num = intField(t, 'time_base_num', i);
	const den = intField(t, 'time_base_den', i);
	if (start === null || end === null) return null;
	const own = num !== null && den !== null ? { num, den } : base;
	if (own === null) return null;
	if (!base) return { start, end, base: own };
	return { start: rebase(start, own, base), end: rebase(end, own, base), base };
}

/** The `order` attribute out of a row's metadata JSON — null unless a finite number was declared.
 *  Tolerant of malformed JSON (a bad row must not take the whole projection down). */
function orderOf(metadata: string): number | null {
	if (!metadata || metadata === '{}') return null;
	try {
		const n = Number((JSON.parse(metadata) as Record<string, unknown>)['order']);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

/** The fields a pending edit may change, as the overlay names them (`${index}:${field}`), and the text a null cell is. */
const CODED = {
	label: ['label', ''],
	status: ['status', ''],
	shape: ['shape_type', ''],
	group: ['group', ''],
	text: ['text', ''],
	source: ['source', ''],
	reviewer: ['reviewer', ''],
	metadata: ['metadata', '{}'],
} as const;

/** The columns of a run of a table's record batches, read once in bulk (`@workbench/image/columns`): the text a row
 *  shows as codes, so a word many rows hold is decoded once, and the numbers as the vectors they are read from. */
interface RunColumns {
	coded: { [K in keyof typeof CODED]: Codes };
	/** Each metadata code's declared reading order. */
	orders: (number | null)[];
	parentId: Codes;
	id: TextColumn;
	modelVersion: TextColumn;
	numbers: Record<'confidence' | 'uncertainty' | 'char_start' | 'char_end' | 'y', Numbers>;
	whole: Record<'time_start' | 'time_end' | 'time_base_num' | 'time_base_den', Numbers>;
	autoAccepted: Uint8Array;
}

/** Rows `from` to `from + numRows` of a table, the record batches `batches` read as one run, its columns when read. */
interface Run {
	from: number;
	numRows: number;
	batches: Table;
	columns: RunColumns | null;
}

function readRun(batches: Table): RunColumns {
	const n = batches.numRows;
	const coded = Object.fromEntries(
		Object.entries(CODED).map(([key, [name, fallback]]) => [
			key,
			readCodes(batches.getChild(name), n, fallback, name),
		]),
	) as RunColumns['coded'];
	const number = (name: string): Numbers => readNumbers(batches.getChild(name), n, false);
	const whole = (name: string): Numbers => readNumbers(batches.getChild(name), n, true);
	rowsRead(n);
	return {
		coded,
		orders: coded.metadata.names.map(orderOf),
		parentId: readCodes(batches.getChild('parent_id'), n, '', 'parent_id'),
		id: readText(batches.getChild('id'), n, 'id'),
		modelVersion: readText(batches.getChild('model_version'), n, 'model_version'),
		numbers: {
			confidence: number('confidence'),
			uncertainty: number('uncertainty'),
			char_start: number('char_start'),
			char_end: number('char_end'),
			y: number('y'),
		},
		whole: {
			time_start: whole('time_start'),
			time_end: whole('time_end'),
			time_base_num: whole('time_base_num'),
			time_base_den: whole('time_base_den'),
		},
		autoAccepted: readTrue(batches.getChild('auto_accepted'), n),
	};
}

/** A numeric column read once: row `i` is `values[i]`, or null where `known[i]` is 0. */
interface Numbers {
	values: Float64Array;
	known: Uint8Array;
}

/** Whether row `i` of a chunk is null, from its validity bitmap (which counts from the chunk's own offset). */
function isNull(data: Data, i: number): boolean {
	const bitmap = data.nullBitmap;
	if (!bitmap || bitmap.length === 0) return false;
	const bit = data.offset + i;
	return (bitmap[bit >> 3]! & (1 << (bit & 7))) === 0;
}

/**
 * A numeric column's rows, read from its buffers as a cell's `get` answers them: a float or a 32-bit integer is a
 * number; a 64-bit integer (a `bigint`) is one only where `whole` (a time, whose units fit a number exactly); a null
 * row, a column of anything else, or no column is null.
 */
function readNumbers(vector: Vector | null, numRows: number, whole: boolean): Numbers {
	const values = new Float64Array(numRows);
	const known = new Uint8Array(numRows);
	if (vector === null || (!DataType.isInt(vector.type) && !DataType.isFloat(vector.type)))
		return { values, known };
	let at = 0;
	for (const chunk of vector.data) {
		const source = chunk.values as ArrayLike<number | bigint>;
		const wide = source instanceof BigInt64Array || source instanceof BigUint64Array;
		for (let i = 0; i < chunk.length; i += 1, at += 1) {
			if ((wide && !whole) || isNull(chunk, i)) continue;
			values[at] = Number(source[i]!);
			known[at] = 1;
		}
	}
	return { values, known };
}

/** Row `i` of a boolean column: 1 where it holds true, 0 where false, null or absent. */
function readTrue(vector: Vector | null, numRows: number): Uint8Array {
	const out = new Uint8Array(numRows);
	if (vector === null || !DataType.isBool(vector.type)) return out;
	let at = 0;
	for (const chunk of vector.data) {
		const bits = chunk.values as Uint8Array;
		for (let i = 0; i < chunk.length; i += 1, at += 1) {
			const bit = chunk.offset + i;
			if (!isNull(chunk, i) && (bits[bit >> 3]! & (1 << (bit & 7))) !== 0) out[at] = 1;
		}
	}
	return out;
}

/** Row `i` of a numeric column, or null. */
function numberAt(column: Numbers, i: number): number | null {
	return column.known[i] === 1 ? column.values[i]! : null;
}

/**
 * A label table's rows as the panels read them, each projected when first asked for and kept. The columns are read in
 * bulk, once per run of record batches, and only when a row of that run is first asked for; a table that is another
 * one with rows appended (`Table.concat`, as a shape drawn on the canvas is) keeps that one's rows and reads only the
 * rows appended. A row a pending edit changed is projected again once forgotten (`forget`). How many rows the columns and
 * the projections read is told to the browser suite's probe (`@workbench/image/rows-read`).
 */
export class RowProjection {
	readonly table: Table;
	readonly base: TimeBase | null;
	readonly #runs: Run[];
	readonly #rows: (AnnoRow | undefined)[];

	private constructor(
		table: Table,
		base: TimeBase | null,
		runs: Run[],
		rows: (AnnoRow | undefined)[],
	) {
		this.table = table;
		this.base = base;
		this.#runs = runs;
		this.#rows = rows;
	}

	/** The projection of `table`, its times as units of `base`; `previous`'s rows kept when `table` is its table with
	 *  rows appended, in the same base. */
	static of(
		table: Table,
		base: TimeBase | null,
		previous: RowProjection | null = null,
	): RowProjection {
		if (previous !== null && sameBase(previous.base, base) && appendedTo(previous.table, table)) {
			const from = previous.table.numRows;
			const run: Run = {
				from,
				numRows: table.numRows - from,
				batches: new Table(table.batches.slice(previous.table.batches.length)),
				columns: null,
			};
			return new RowProjection(table, base, [...previous.#runs, run], previous.#rows.slice());
		}
		const run: Run = { from: 0, numRows: table.numRows, batches: table, columns: null };
		return new RowProjection(table, base, [run], []);
	}

	/** Project row `i` again when it is next asked for: a pending edit changed it. */
	forget(i: number): void {
		this.#rows[i] = undefined;
	}

	/** Row `i`, its pending edits (`overrides`, keyed `${index}:${field}`) winning over the table. */
	row(i: number, overrides: ReadonlyMap<string, string>): AnnoRow {
		const kept = this.#rows[i];
		if (kept !== undefined) return kept;
		const row = this.#project(i, overrides);
		this.#rows[i] = row;
		rowsRead(1);
		return row;
	}

	/** Every row, in table order. */
	all(overrides: ReadonlyMap<string, string>): AnnoRow[] {
		const out: AnnoRow[] = new Array<AnnoRow>(this.table.numRows);
		let projected = 0;
		for (let i = 0; i < out.length; i++) {
			let row = this.#rows[i];
			if (row === undefined) {
				row = this.#project(i, overrides);
				this.#rows[i] = row;
				projected += 1;
			}
			out[i] = row;
		}
		rowsRead(projected);
		return out;
	}

	#project(i: number, overrides: ReadonlyMap<string, string>): AnnoRow {
		const run = this.#runOf(i);
		const columns = (run.columns ??= readRun(run.batches));
		const at = i - run.from;
		const edited = overrides.size > 0;
		const field = (key: keyof typeof CODED): string => {
			const pending = edited ? overrides.get(`${i}:${CODED[key][0]}`) : undefined;
			if (pending !== undefined) return pending;
			const { codes, names } = columns.coded[key];
			return names[codes[at]!]!;
		};
		const pendingMetadata = edited ? overrides.get(`${i}:metadata`) : undefined;
		const metadata = pendingMetadata ?? field('metadata');
		const order =
			pendingMetadata === undefined
				? columns.orders[columns.coded.metadata.codes[at]!]!
				: orderOf(pendingMetadata);
		const time = this.#time(columns, at);
		const { numbers } = columns;
		return {
			index: i,
			id: textAt(columns.id, at) ?? String(i),
			label: field('label'),
			status: field('status'),
			shape: field('shape'),
			group: field('group'),
			text: field('text'),
			source: field('source'),
			reviewer: field('reviewer'),
			confidence: numberAt(numbers.confidence, at),
			uncertainty: numberAt(numbers.uncertainty, at),
			modelVersion: textAt(columns.modelVersion, at),
			autoAccepted: columns.autoAccepted[at] === 1,
			tStart: time?.start ?? null,
			tEnd: time?.end ?? null,
			timeBase: time?.base ?? null,
			parentId: columns.parentId.names[columns.parentId.codes[at]!]!,
			charStart: numberAt(numbers.char_start, at),
			charEnd: numberAt(numbers.char_end, at),
			y: numberAt(numbers.y, at),
			metadata,
			order,
		};
	}

	/** A row's time as `timeOf` reads it, from the run's columns. */
	#time(columns: RunColumns, at: number): { start: number; end: number; base: TimeBase } | null {
		const { whole } = columns;
		const start = numberAt(whole.time_start, at);
		const end = numberAt(whole.time_end, at);
		if (start === null || end === null) return null;
		const num = numberAt(whole.time_base_num, at);
		const den = numberAt(whole.time_base_den, at);
		const own = num !== null && den !== null ? { num, den } : this.base;
		if (own === null) return null;
		if (!this.base) return { start, end, base: own };
		return {
			start: rebase(start, own, this.base),
			end: rebase(end, own, this.base),
			base: this.base,
		};
	}

	#runOf(i: number): Run {
		const runs = this.#runs;
		for (let k = runs.length - 1; k > 0; k -= 1) if (i >= runs[k]!.from) return runs[k]!;
		return runs[0]!;
	}
}

function sameBase(a: TimeBase | null, b: TimeBase | null): boolean {
	return a === b || (a !== null && b !== null && a.num === b.num && a.den === b.den);
}

/** Project the whole table to AnnoRows, overlay-aware, with pending deletes filtered (the sidebar reflects a delete
 *  immediately; the canvas reconciles on save+reload); with `base`, every time as units of the media's own base. */
export function projectRows(
	t: Table,
	overrides: ReadonlyMap<string, string>,
	deletes: readonly string[],
	base: TimeBase | null = null,
): AnnoRow[] {
	const out = RowProjection.of(t, base).all(overrides);
	if (deletes.length === 0) return out;
	const gone = new Set(deletes);
	return out.filter((r) => !gone.has(r.id));
}
