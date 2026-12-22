/** What became of a query that has no answer, headed in a few words by the rule or the bound the viewer names
 *  (`viewer.services.sql_query`), and by its status where it names none. Pure. */
import type { Failure } from './query.svelte.ts';

const BY_REASON: Readonly<Record<string, string>> = {
	empty: 'There is nothing to run',
	statement: 'A query only reads',
	names: 'Two tables share this name',
	source: 'These tables are not open to queries',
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
