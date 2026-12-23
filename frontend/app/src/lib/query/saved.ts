/**
 * The queries a saved view holds, each by its name (`StoredView.queries`, `#lib/dock/store.ts`), which go with it when it is
 * shared. They are read as the view's other parts are: nothing in them is trusted for where it was kept. Pure.
 */
import * as v from 'valibot';
import { AskedSchema, oversized } from '#lib/api/query.api.ts';

const SavedQuerySchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
	asked: AskedSchema,
});
export type SavedQuery = Readonly<v.InferOutput<typeof SavedQuerySchema>>;

/** The most one view holds: how many, and how large, which leaves its arrangement room in what the annotator takes of a
 *  shared view (`MAX_SNAPSHOT_BYTES` in `annotator.api.v1.endpoints.views`). */
export const MOST_SAVED = 20;
const MOST_SAVED_KB = 32;

/** The queries a view was kept with, none where it holds none; null where what it holds are not queries. */
export function savedOf(kept: unknown): SavedQuery[] | null {
	const read = v.safeParse(v.optional(v.array(SavedQuerySchema), []), kept);
	return read.success ? read.output : null;
}

/** `held` with `query` at `at`, the first unless told, and none other of its name. */
export const withQuery = (held: readonly SavedQuery[], query: SavedQuery, at = 0): SavedQuery[] =>
	held.filter(({ name }) => name !== query.name).toSpliced(at, 0, query);

/** Why a view cannot hold `queries`; null where it can. A view with one the viewer would not take for its size is not read
 *  again ({@link savedOf}). They are measured as the annotator measures a view, which writes each letter outside ASCII as
 *  an escape. */
export function overfull(queries: readonly SavedQuery[]): string | null {
	const [large] = queries.flatMap(({ asked }) => oversized(asked) ?? []);
	if (large !== undefined) return large;
	if (queries.length > MOST_SAVED) return `a view holds at most ${MOST_SAVED} queries`;
	const size = JSON.stringify(queries).replace(/[^ -~]/g, '\\u0000').length;
	return size > MOST_SAVED_KB * 1024 ? `a view holds at most ${MOST_SAVED_KB} KB of queries` : null;
}
