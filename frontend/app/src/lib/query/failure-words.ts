/** Why a query, a later page of its answer or the drawing of one did not come, headed in a few words by the rule or the
 *  bound the viewer names (`viewer.services.queries`), and by its status where it names none. Pure. */
import type { ApiResult } from '#lib/api/client.ts';
import { refusalOf, type QueryPlace } from '#lib/api/query.api.ts';

export interface Failure {
	status: number;
	/** The rule or the bound it met, as the viewer names it, or `size`, which the app names itself ({@link tooLarge}); null
	 *  where none is named. */
	reason: string | null;
	detail: string;
	at: QueryPlace | null;
}

/** How the viewer refuses any read of a table Lance cannot read (`workbench.lancekit.unreadable`). */
const UNREADABLE = 'about:blank#table-unreadable';

export function failureOf({
	status,
	detail,
	type,
	extensions,
}: Extract<ApiResult<never>, { ok: false }>): Failure {
	const { reason, at } = refusalOf(extensions);
	return { status, detail, reason: type === UNREADABLE ? 'table' : reason, at };
}

/** Of a query not asked at all, for its size: `why` as `oversized` words it (`#lib/api/query.api.ts`). */
export const tooLarge = (why: string): Failure => ({
	status: 0,
	reason: 'size',
	detail: `It was not asked: ${why}.`,
	at: null,
});

const BY_REASON: Readonly<Record<string, string>> = {
	empty: 'There is nothing to run',
	size: 'The query is too large to run',
	statement: 'A query only reads',
	names: 'Two tables share this name',
	table: 'A table cannot be read',
	source: 'These tables are not open to queries',
	graph: 'There is no graph to ask',
	parameter: 'A value is missing or of another kind',
	plan: 'The query could not be understood',
	media: 'A query does not read media',
	run: 'The query failed as it read the rows',
	deadline: 'Stopped at the time limit',
	memory: 'Stopped at the memory limit',
	bytes: 'One row is larger than an answer',
	ended: 'The query ended without an answer',
};

export function headed({ status, reason }: Pick<Failure, 'status' | 'reason'>): string {
	const named = reason === null ? undefined : BY_REASON[reason];
	if (named !== undefined) return named;
	if (status === 0) return 'No answer came';
	if (status === 409) return 'The rows are not the same any more';
	if (status === 503) return 'The query could not be run now';
	return 'The query could not be run';
}
