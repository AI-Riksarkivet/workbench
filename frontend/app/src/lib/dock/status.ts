/**
 * What a dataset page's status bar says of the dataset, in words: whether it is described and by what, what it holds
 * and at which versions the page reads it, and which tables have a newer version than that. Pure, so each wording is
 * held by its unit test; the bar (`DatasetStatus.svelte`) draws them.
 */
import type { DatasetFacts } from '#lib/api/datasets.api.ts';

/** Who declared a dataset's descriptor, as the viewer's facts name it. */
type DeclaredBy = DatasetFacts['declared_by'];

/** The description segment: its words in the line, and whether it is a plain table. */
export interface DescriptionStatus {
	text: string;
	plain: boolean;
}

const BY: Record<NonNullable<DeclaredBy>, string> = {
	file: 'Described by the deployment',
	stamp: 'Described by its pipeline',
	person: 'Described by a person',
};

/** Whether the dataset is described, and by what; a plain table says why it is one. `dead`: a person's description of
 *  it names a table that no longer exists, so it applies to nobody (the annotator's record of it says so). */
export function describedAs(
	facts: Pick<DatasetFacts, 'stamped' | 'declared_by' | 'problem'>,
	dead = false,
): DescriptionStatus {
	if (facts.stamped && facts.declared_by) return { text: BY[facts.declared_by], plain: false };
	if (facts.problem || dead)
		return { text: 'Plain table: its description could not be used', plain: true };
	return { text: 'Plain table: not described', plain: true };
}

/** The tables segment: how many tables the page reads, and, where every read names the version the page opened the
 *  table at (a plain table's rows, row and set-ups), that the versions are pinned. A described dataset's panels read
 *  each table at its latest version as they read, so its versions are not said to be pinned. */
export function tablesText(facts: Pick<DatasetFacts, 'stamped' | 'tables'>): string {
	const count = Object.keys(facts.tables).length;
	const tables = count === 1 ? '1 table' : `${count} tables`;
	if (facts.stamped) return tables;
	return count === 1 ? `${tables}, version pinned` : `${tables}, versions pinned`;
}

/** A table the page reads at one version whose store now holds a newer one. */
export interface NewerTable {
	table: string;
	read: number;
	latest: number;
}

/** The tables of `read` (the versions the page reads at) that `latest` (the versions the dataset reports now) holds a
 *  newer version of, by name. A table `latest` does not name (one the check did not reach) is not said to be newer. */
export function newerTables(
	read: Readonly<Record<string, { version: number }>>,
	latest: Readonly<Record<string, { version: number }>>,
): NewerTable[] {
	return Object.entries(read)
		.flatMap(([table, at]) => {
			const now = latest[table]?.version;
			return now !== undefined && now > at.version
				? [{ table, read: at.version, latest: now }]
				: [];
		})
		.sort((a, b) => a.table.localeCompare(b.table));
}

/** The newer-version notice's words: the table by name when it is one. */
export function newerText(newer: readonly NewerTable[]): string {
	if (newer.length === 1) return `A newer version of ${newer[0]?.table} exists`;
	return `Newer versions of ${newer.length} tables exist`;
}
