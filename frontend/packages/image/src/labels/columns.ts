import { DataType, Table, type Data, type Vector } from 'apache-arrow';

/**
 * A task's label table read as columns (`docs/design/renderer.md` §2.5): each column once, in bulk, from its Arrow
 * buffers, with no per-row `get` and no per-vertex read. The table is read as it is handed over; nothing here
 * asks it for another shape.
 */

/** A text column as its bytes: row `i` is `values[offsets[i]..offsets[i + 1]]`, UTF-8; a null row is empty. */
export interface TextColumn {
	offsets: Int32Array;
	values: Uint8Array;
	/** 1 where the row is null. */
	nulls: Uint8Array;
}

/** A text column as small integer codes: row `i` is `names[codes[i]]`. Equal text is one code; a null row is the
 *  column's fallback text, and the code of that text when a row also holds it. */
export interface Codes {
	codes: Uint32Array;
	names: string[];
}

/** The rows of a polygon list column: row `i`'s flat `[x0, y0, x1, y1, …]` is
 *  `values[offsets[i]..offsets[i + 1]]`; a null or absent polygon is empty. */
export interface PolygonColumn {
	offsets: Int32Array;
	values: Float32Array;
}

/** Everything the canvas engine reads of a label table. */
export interface LabelColumns {
	numRows: number;
	x: Float32Array;
	y: Float32Array;
	width: Float32Array;
	height: Float32Array;
	/** A box's turn about its centre, in radians; 0 for none. */
	rotation: Float32Array;
	polygon: PolygonColumn;
	id: TextColumn;
	/** A brush mask's run lengths (COCO's compressed string, `./mask-rle.ts`) and the rows and columns
	 *  of the picture they cover, 0 where a row states none. */
	mask: TextColumn;
	maskHeight: Int32Array;
	maskWidth: Int32Array;
	shapeType: Codes;
	status: Codes;
	label: Codes;
	group: Codes;
	source: Codes;
	modelVersion: Codes;
}

/** The text columns read as codes, and the text a null row stands for in each: a row with no status is a model's
 *  proposal, as a table that keeps proposals beside labels writes one. */
const CODED = {
	shapeType: ['shape_type', ''],
	status: ['status', 'prediction'],
	label: ['label', ''],
	group: ['group', ''],
	source: ['source', ''],
	modelVersion: ['model_version', ''],
} as const;

/** Read a label table's columns once. A column the table lacks reads as every row null. */
export function readLabelColumns(table: Table): LabelColumns {
	const numRows = table.numRows;
	const coded = (key: keyof typeof CODED): Codes => {
		const [name, fallback] = CODED[key];
		return readCodes(table.getChild(name), numRows, fallback, name);
	};
	const polygon = readPolygons(table.getChild('polygon'), numRows);
	return {
		numRows,
		...boxed(
			{
				x: readFloats(table.getChild('x'), numRows),
				y: readFloats(table.getChild('y'), numRows),
				width: readFloats(table.getChild('width'), numRows),
				height: readFloats(table.getChild('height'), numRows),
			},
			polygon,
		),
		rotation: readFloats(table.getChild('rotation'), numRows),
		polygon,
		id: readText(table.getChild('id'), numRows, 'id'),
		mask: readText(table.getChild('mask'), numRows, 'mask'),
		maskHeight: readInts(table.getChild('mask_height'), numRows),
		maskWidth: readInts(table.getChild('mask_width'), numRows),
		shapeType: coded('shapeType'),
		status: coded('status'),
		label: coded('label'),
		group: coded('group'),
		source: coded('source'),
		modelVersion: coded('modelVersion'),
	};
}

type Boxes = Pick<LabelColumns, 'x' | 'y' | 'width' | 'height'>;

/** `boxes`, each row of points that states no box given the one around them: the canvas writes a path's box beside it,
 *  and a table made elsewhere may not, whose shapes are picked and named by their boxes all the same. The columns are
 *  copied only where a row needs it. */
function boxed(boxes: Boxes, { offsets, values }: PolygonColumn): Boxes {
	let out = boxes;
	for (let i = 0; i < offsets.length - 1; i += 1) {
		const [from, to] = [offsets[i]!, offsets[i + 1]!];
		if (to - from < 4 || boxes.width[i]! > 0 || boxes.height[i]! > 0) continue;
		if (out === boxes)
			out = {
				x: boxes.x.slice(),
				y: boxes.y.slice(),
				width: boxes.width.slice(),
				height: boxes.height.slice(),
			};
		let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
		for (let k = from; k + 1 < to; k += 2) {
			minX = Math.min(minX, values[k]!);
			maxX = Math.max(maxX, values[k]!);
			minY = Math.min(minY, values[k + 1]!);
			maxY = Math.max(maxY, values[k + 1]!);
		}
		out.x[i] = minX;
		out.y[i] = minY;
		out.width[i] = maxX - minX;
		out.height[i] = maxY - minY;
	}
	return out;
}

/** Whether row `i` of a chunk is null, from its validity bitmap (which counts from the chunk's own offset). */
function isNull(data: Data, i: number): boolean {
	const bitmap = data.nullBitmap;
	if (!bitmap || bitmap.length === 0) return false;
	const bit = data.offset + i;
	return (bitmap[bit >> 3]! & (1 << (bit & 7))) === 0;
}

/** A float column as one `Float32Array`: a view of the buffer when the column is one chunk of floats, else one copy. */
function readFloats(vector: Vector | null, numRows: number): Float32Array {
	if (vector === null) return new Float32Array(numRows);
	const chunks = vector.data;
	if (chunks.length === 1 && chunks[0]!.values instanceof Float32Array)
		return chunks[0]!.values.subarray(0, numRows);
	const out = new Float32Array(numRows);
	let at = 0;
	for (const chunk of chunks) {
		const values = chunk.values as ArrayLike<number>;
		for (let i = 0; i < chunk.length; i += 1) out[at + i] = Number(values[i] ?? 0);
		at += chunk.length;
	}
	return out;
}

/** A 32-bit integer column as one `Int32Array`, a null row 0: one copy, since its values under a null row are any. */
function readInts(vector: Vector | null, numRows: number): Int32Array {
	const out = new Int32Array(numRows);
	if (vector === null) return out;
	let at = 0;
	for (const chunk of vector.data) {
		const values = chunk.values as ArrayLike<number>;
		for (let i = 0; i < chunk.length; i += 1)
			out[at + i] = isNull(chunk, i) ? 0 : Number(values[i] ?? 0);
		at += chunk.length;
	}
	return out;
}

/** A list-of-floats column as one offsets array and one values array: the values are a view of the buffer when the
 *  column is one chunk with no null row, else one copy that leaves a null row's values out. */
function readPolygons(vector: Vector | null, numRows: number): PolygonColumn {
	const offsets = new Int32Array(numRows + 1);
	if (vector === null || !DataType.isList(vector.type))
		return { offsets, values: new Float32Array(0) };
	const chunks = vector.data;
	const first = chunks[0];
	const child = first?.children[0]?.values;
	if (
		chunks.length === 1 &&
		first !== undefined &&
		first.nullCount === 0 &&
		child instanceof Float32Array
	) {
		const source = first.valueOffsets as Int32Array;
		const base = source[0]!;
		for (let i = 0; i <= numRows; i += 1) offsets[i] = source[i]! - base;
		return { offsets, values: child.subarray(base, base + offsets[numRows]!) };
	}
	let total = 0;
	for (const chunk of chunks) {
		const source = chunk.valueOffsets as Int32Array;
		for (let i = 0; i < chunk.length; i += 1)
			if (!isNull(chunk, i)) total += source[i + 1]! - source[i]!;
	}
	const values = new Float32Array(total);
	let row = 0;
	let at = 0;
	for (const chunk of chunks) {
		// A chunk with no rows may be arrow-js's placeholder for a stream with no record batch, whose list has no child.
		if (chunk.length === 0) continue;
		const source = chunk.valueOffsets as Int32Array;
		const child = chunk.children[0]!.values as ArrayLike<number>;
		for (let i = 0; i < chunk.length; i += 1) {
			if (!isNull(chunk, i)) {
				for (let k = source[i]!; k < source[i + 1]!; k += 1) values[at++] = child[k]!;
			}
			row += 1;
			offsets[row] = at;
		}
	}
	return { offsets, values };
}

/** Whether a column type is text the reader takes: UTF-8, large UTF-8, or a dictionary of either. */
function isText(type: DataType): boolean {
	if (DataType.isUtf8(type) || DataType.isLargeUtf8(type)) return true;
	return DataType.isDictionary(type) && isText(type.dictionary);
}

/**
 * A text column as its bytes: a view of the buffer when the column is one chunk of UTF-8, else one copy, a dictionary
 * column's rows each its word's bytes. No column reads as every row null; a column of any other type is refused, by
 * name, rather than read as nothing.
 */
export function readText(vector: Vector | null, numRows: number, name: string): TextColumn {
	const offsets = new Int32Array(numRows + 1);
	const nulls = new Uint8Array(numRows);
	if (vector === null) {
		nulls.fill(1);
		return { offsets, values: new Uint8Array(0), nulls };
	}
	if (!isText(vector.type))
		throw new TypeError(
			`the label column '${name}' is ${String(vector.type)}: the canvas reads it as text (utf8, large_utf8, or a dictionary of either)`,
		);
	const chunks = vector.data;
	const first = chunks[0];
	if (chunks.length === 1 && first !== undefined && DataType.isUtf8(first.type)) {
		const source = first.valueOffsets as Int32Array;
		const base = source[0]!;
		for (let i = 0; i < numRows; i += 1) {
			if (isNull(first, i)) nulls[i] = 1;
			offsets[i + 1] = source[i + 1]! - base;
		}
		// A null row may still name bytes; it is read as empty wherever its bytes are asked for (`textBytes`).
		const values = (first.values as Uint8Array).subarray(base, base + offsets[numRows]!);
		return { offsets, values, nulls };
	}
	const readers = chunks.map((chunk) => chunkText(chunk, name));
	let total = 0;
	for (let c = 0; c < chunks.length; c += 1)
		for (let i = 0; i < chunks[c]!.length; i += 1) total += readers[c]!(i)?.length ?? 0;
	const values = new Uint8Array(total);
	let row = 0;
	let at = 0;
	for (let c = 0; c < chunks.length; c += 1) {
		for (let i = 0; i < chunks[c]!.length; i += 1) {
			const bytes = readers[c]!(i);
			if (bytes === null) nulls[row] = 1;
			else {
				values.set(bytes, at);
				at += bytes.length;
			}
			row += 1;
			offsets[row] = at;
		}
	}
	return { offsets, values, nulls };
}

/** Row `i`'s bytes of one text chunk, or null for a null row: from its offsets (32 or 64 bits), or a dictionary
 *  chunk's word at the row's index. */
function chunkText(chunk: Data, name: string): (i: number) => Uint8Array | null {
	if (DataType.isDictionary(chunk.type)) {
		const dictionary = chunk.dictionary;
		const words =
			dictionary === undefined
				? readText(null, 0, name)
				: readText(dictionary, dictionary.length, name);
		const indices = chunk.values as ArrayLike<number | bigint>;
		return (i) => {
			if (isNull(chunk, i)) return null;
			const word = Number(indices[i]!);
			return words.nulls[word] === 1 ? null : textBytes(words, word);
		};
	}
	const bounds = chunk.valueOffsets as ArrayLike<number | bigint>;
	const bytes = chunk.values as Uint8Array;
	return (i) =>
		isNull(chunk, i) ? null : bytes.subarray(Number(bounds[i]!), Number(bounds[i + 1]!));
}

/** Row `i`'s bytes; empty for a null row. */
export function textBytes(column: TextColumn, i: number): Uint8Array {
	if (column.nulls[i] === 1) return column.values.subarray(0, 0);
	return column.values.subarray(column.offsets[i]!, column.offsets[i + 1]!);
}

const utf8 = new TextDecoder();

/** Row `i`'s text, or null for a null row. */
export function textAt(column: TextColumn, i: number): string | null {
	if (column.nulls[i] === 1) return null;
	return utf8.decode(textBytes(column, i));
}

/**
 * A text column as codes. A dictionary column's codes are its indices (`dictionaryCodes`), with no row's text read; any
 * other text column is interned in one pass over its bytes: each row's bytes are hashed (FNV-1a) and compared with the
 * first row that hashed alike, and only the first row of each distinct text is decoded. A null row is `fallback`.
 */
export function readCodes(
	vector: Vector | null,
	numRows: number,
	fallback: string,
	name: string,
): Codes {
	if (vector !== null && DataType.isDictionary(vector.type) && isText(vector.type.dictionary))
		return dictionaryCodes(vector, numRows, fallback, name);
	const column = readText(vector, numRows, name);
	const codes = new Uint32Array(numRows);
	const names: string[] = [];
	const byName = new Map<string, number>();
	/** Each hash's code and the row that first held it. */
	const byHash = new Map<number, number>();
	const firstRow: number[] = [];
	const { offsets, values, nulls } = column;
	const named = (name: string): number => {
		let code = byName.get(name);
		if (code === undefined) {
			code = names.length;
			names.push(name);
			byName.set(name, code);
			firstRow.push(-1);
		}
		return code;
	};
	for (let i = 0; i < numRows; i += 1) {
		if (nulls[i] === 1) {
			codes[i] = named(fallback);
			continue;
		}
		const from = offsets[i]!;
		const to = offsets[i + 1]!;
		let hash = 0x811c9dc5;
		for (let k = from; k < to; k += 1) hash = Math.imul(hash ^ values[k]!, 0x01000193);
		const seen = byHash.get(hash);
		if (seen !== undefined && sameBytes(values, from, to, firstRow[seen]!, offsets)) {
			codes[i] = seen;
			continue;
		}
		// A text not seen yet, or another text with the same hash: decoded, and named by its text.
		const code = named(utf8.decode(values.subarray(from, to)));
		if (firstRow[code] === -1) firstRow[code] = i;
		if (seen === undefined) byHash.set(hash, code);
		codes[i] = code;
	}
	return { codes, names };
}

/**
 * A dictionary column's codes: the first chunk's words are the names, in its order (a null word aside), so its indices
 * are its rows' codes. Each later chunk (a table grown by `concat`, whose appended batch carries a dictionary of its
 * own) has its words named once, a word already named keeping its code and a new one taking the next, and its rows
 * coded through that. Text is decoded once per dictionary word, never per row. A null row, or a row whose word is
 * null, is `fallback`, named when a row first needs it.
 */
function dictionaryCodes(vector: Vector, numRows: number, fallback: string, name: string): Codes {
	const codes = new Uint32Array(numRows);
	const names: string[] = [];
	const byName = new Map<string, number>();
	const named = (text: string): number => {
		let code = byName.get(text);
		if (code === undefined) {
			code = names.length;
			names.push(text);
			byName.set(text, code);
		}
		return code;
	};
	let row = 0;
	for (const chunk of vector.data) {
		const dictionary = chunk.dictionary;
		const words = dictionary === undefined ? 0 : dictionary.length;
		const text = readText(dictionary ?? null, words, name);
		// A null word is the fallback's code, named only when a row holds it: -1 until then.
		const byWord = new Int32Array(words);
		for (let w = 0; w < words; w += 1) {
			const word = textAt(text, w);
			byWord[w] = word === null ? -1 : named(word);
		}
		const indices = chunk.values as ArrayLike<number | bigint>;
		for (let i = 0; i < chunk.length; i += 1, row += 1) {
			const code = isNull(chunk, i) ? -1 : byWord[Number(indices[i]!)]!;
			codes[row] = code < 0 ? named(fallback) : code;
		}
	}
	return { codes, names };
}

/** Whether rows `from..to` and row `row` hold the same bytes. A code first named by a null row (`row` -1) holds none. */
function sameBytes(
	values: Uint8Array,
	from: number,
	to: number,
	row: number,
	offsets: Int32Array,
): boolean {
	if (row < 0) return false;
	const start = offsets[row]!;
	if (offsets[row + 1]! - start !== to - from) return false;
	for (let k = 0; k < to - from; k += 1) if (values[from + k] !== values[start + k]) return false;
	return true;
}

/** Whether `next` is `previous` with rows appended (`Table.concat` keeps every chunk of each column it had). */
export function appendedTo(previous: Table, next: Table): boolean {
	if (next.numRows <= previous.numRows || next.batches.length <= previous.batches.length)
		return false;
	if (next.schema.fields.length !== previous.schema.fields.length) return false;
	for (let c = 0; c < previous.numCols; c += 1) {
		const was = previous.getChildAt(c)?.data ?? [];
		const now = next.getChildAt(c)?.data ?? [];
		for (let k = 0; k < was.length; k += 1) if (was[k] !== now[k]) return false;
	}
	return true;
}

/**
 * The columns of `table`, a table `previous` was read from with rows appended since (`Table.concat`, as a shape drawn on
 * the canvas is): only the appended rows are read, from the record batches past the first `batches`, and joined onto
 * `previous`'s. Each column is copied once; the appended rows' text is coded by `previous`'s names, a text they hold
 * keeping its code and a new one taking the next, so every code `previous` gave stays.
 */
export function appendLabelColumns(
	previous: LabelColumns,
	table: Table,
	batches: number,
): LabelColumns {
	const added = readLabelColumns(new Table(table.batches.slice(batches)));
	return {
		numRows: previous.numRows + added.numRows,
		x: joined(previous.x, added.x),
		y: joined(previous.y, added.y),
		width: joined(previous.width, added.width),
		height: joined(previous.height, added.height),
		rotation: joined(previous.rotation, added.rotation),
		polygon: {
			offsets: joinedOffsets(previous.polygon.offsets, added.polygon.offsets),
			values: joined(previous.polygon.values, added.polygon.values),
		},
		id: joinedText(previous.id, added.id),
		mask: joinedText(previous.mask, added.mask),
		maskHeight: joined(previous.maskHeight, added.maskHeight),
		maskWidth: joined(previous.maskWidth, added.maskWidth),
		shapeType: appendCodes(previous.shapeType, added.shapeType),
		status: appendCodes(previous.status, added.status),
		label: appendCodes(previous.label, added.label),
		group: appendCodes(previous.group, added.group),
		source: appendCodes(previous.source, added.source),
		modelVersion: appendCodes(previous.modelVersion, added.modelVersion),
	};
}

/** `a` then `b`, in one array of their type. */
function joined<T extends Float32Array | Int32Array | Uint8Array>(a: T, b: T): T {
	const out = new (a.constructor as new (length: number) => T)(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** Two offsets arrays as one: `b`'s rows after `a`'s, each moved past `a`'s last value. */
function joinedOffsets(a: Int32Array, b: Int32Array): Int32Array {
	const rows = a.length - 1;
	const out = new Int32Array(rows + b.length);
	out.set(a);
	const end = a[rows]!;
	for (let i = 1; i < b.length; i += 1) out[rows + i] = end + b[i]!;
	return out;
}

function joinedText(a: TextColumn, b: TextColumn): TextColumn {
	return {
		offsets: joinedOffsets(a.offsets, b.offsets),
		values: joined(a.values, b.values),
		nulls: joined(a.nulls, b.nulls),
	};
}

/** The codes of `before`'s rows followed by `after`'s, `after`'s names coded as `before` codes them (a name it lacks
 *  coded next): the codes of a column whose table grew, read only for the rows appended. */
export function appendCodes(before: Codes, after: Codes): Codes {
	const merged: Codes = { codes: new Uint32Array(0), names: [...before.names] };
	const as = after.names.map((name) => codeOf(merged, name));
	const out = new Uint32Array(before.codes.length + after.codes.length);
	out.set(before.codes);
	for (let i = 0; i < after.codes.length; i += 1)
		out[before.codes.length + i] = as[after.codes[i]!]!;
	merged.codes = out;
	return merged;
}

/** The code of `name` in `codes`, added when it holds none: an edit's text on a row (`setFieldOverride`). */
export function codeOf(codes: Codes, name: string): number {
	const found = codes.names.indexOf(name);
	if (found >= 0) return found;
	codes.names.push(name);
	return codes.names.length - 1;
}
