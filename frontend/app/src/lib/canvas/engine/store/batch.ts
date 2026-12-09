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

/** A cell as its field's builder takes it: a 64-bit integer field (a label's `time_start` and `time_end`) holds a
 *  `bigint`, and its builder refuses a JS number (`Invalid argument type in ToBigInt`); a row states one as a number,
 *  which holds every frame or sample number a medium has (2^53 samples at 192 kHz is 1,500 years). */
function cell(type: DataType, value: unknown): unknown {
	if (typeof value === 'number' && DataType.isInt(type) && type.bitWidth === 64)
		return BigInt(value);
	return value ?? null;
}

/**
 * Build a Table containing only `rows`, using `schema`'s EXACT field types
 * (Float32 stays Float32, Dictionary<Utf8> appends a delta, List<Float32> kept).
 * Because the schema matches the base, the result `concat`s onto it cleanly —
 * O(rows), not O(total). Used by interactive appends AND streamed inference.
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
