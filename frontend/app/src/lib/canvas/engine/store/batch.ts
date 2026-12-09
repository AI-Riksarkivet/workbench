/**
 * Arrow batch construction — the one engine primitive the annotator's optimistic
 * append path uses. (Extracted from the removed AnnotationStore — see the note in
 * engine/index.ts — so the live code carries none of that dead weight.)
 */
import {
	type Data,
	DataType,
	makeBuilder,
	makeData,
	RecordBatch,
	type Schema,
	Struct,
	type Table,
	Table as ArrowTable,
} from 'apache-arrow';

/** A cell as its field's builder takes it. A 64-bit integer field (a label's `time_start` and `time_end`) holds a
 *  `bigint`, and its builder refuses a JS number (`Invalid argument type in ToBigInt`); a row states one as a number,
 *  which holds every frame or sample number a medium has (2^53 samples at 192 kHz is 1,500 years). A dictionary of
 *  text (a label's class, label format 3) takes the name a row states, which its builder adds to the batch's own
 *  dictionary the first time the batch holds it. */
function cell(type: DataType, value: unknown): unknown {
	if (typeof value === 'number' && DataType.isInt(type) && type.bitWidth === 64)
		return BigInt(value);
	return value ?? null;
}

/**
 * Build a Table containing only `rows`, using `schema`'s EXACT field types (Float32 stays Float32, List<Float32> kept,
 * a Dictionary<Utf8> column a dictionary of the words these rows hold). Because the schema matches the base, the result
 * `concat`s onto it cleanly: O(rows), not O(total). The appended batch's dictionary is its own, not an extension of the
 * base's (apache-arrow 21.2.0's builder starts each one empty, measured in bun 2026-12-09), so a class drawn mid-session
 * is a word of its batch, and a reader codes each chunk's words by name (`#lib/gpu/labels/columns.ts`). Used by
 * interactive appends and by compare's second layer.
 */
export function buildBatchTable(schema: Schema, rows: Record<string, unknown>[]): Table {
	const children: Data[] = [];
	for (const field of schema.fields) {
		const builder = makeBuilder({
			type: field.type,
			nullValues: [null, undefined],
		});
		for (const row of rows) builder.append(cell(field.type, row[field.name]));
		children.push(builder.finish().flush());
	}
	const structData = makeData({
		type: new Struct(schema.fields),
		length: rows.length,
		children,
	});
	return new ArrowTable(schema, new RecordBatch(schema, structData));
}
