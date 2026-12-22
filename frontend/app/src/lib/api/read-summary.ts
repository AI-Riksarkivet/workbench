/**
 * What a data answer of the viewer or search says it read, in its `X-Read-Summary` header
 * (`workbench.lancekit.read_summary`, `docs/design/data-path.md` §10): the one parser of it. A member it leaves out has
 * nothing to say; `bytes` left out are bytes nothing counted, never none.
 */
import * as v from 'valibot';

const Count = v.pipe(v.number(), v.minValue(0));
const Cost = v.object({ ms: Count, bytes: v.optional(Count) });

const ReadSummary = v.object({
	/** The door, as the service's own route template. */
	door: v.optional(v.string()),
	tables: v.optional(v.array(v.object({ table: v.string(), version: Count })), []),
	/** What was asked of them, in words. */
	asked: v.optional(v.string()),
	columns: v.optional(v.array(v.string()), []),
	rows: v.optional(Count),
	/** What this read's scans asked of the store. */
	bytes: v.optional(Count),
	/** How long the service took. */
	ms: Count,
	/** The answer came from the pod's kept answers: what reading it had cost. */
	kept: v.optional(Cost),
	cut: v.optional(v.array(v.object({ bound: v.string(), value: v.string() })), []),
	/** How many more tables and columns were read than are named. */
	more_tables: v.optional(Count, 0),
	more_columns: v.optional(Count, 0),
});
export type ReadSummary = v.InferOutput<typeof ReadSummary>;

/** The summary `headers` carry, or null where they carry none that reads. */
export function summaryOf(headers: Headers): ReadSummary | null {
	const raw = headers.get('x-read-summary');
	if (raw === null) return null;
	try {
		const read = v.safeParse(ReadSummary, JSON.parse(raw));
		return read.success ? read.output : null;
	} catch {
		return null;
	}
}
