/**
 * What a dataset page's status bar says of the dataset, in words: that nothing describes it yet, where nothing does; how
 * many tables it holds and when the newest of what the page reads was written; and which tables have a newer version
 * than that. Pure, so each wording is held by its unit test; the bar (`DatasetStatus.svelte`) draws them.
 */
import type { AsOf, DatasetFacts } from '#lib/api/datasets.api.ts';
import type { TableAt } from '#lib/api/reading.ts';
import type { GoneVersion } from '#lib/api/version-gone.svelte.ts';
import { formatMoment } from '#lib/dates.ts';
import { counted } from './panel-footer.ts';

/** What the bar says of a dataset no description applies to, and offers who may describe it. */
export interface Undescribed {
	text: string;
	act: string;
	/** Whether it has a description, which could not be used. */
	unused: boolean;
}

/** What the bar says of a dataset nothing describes, or null of a described one, which needs nothing said: who described
 *  it is the Schema panel's. `dead`: a person's description of it names a table that no longer exists, so it applies to
 *  nobody (the annotator's record of it says so). */
export function undescribed(
	facts: Pick<DatasetFacts, 'stamped' | 'problem'>,
	dead = false,
): Undescribed | null {
	if (facts.stamped) return null;
	return facts.problem !== null || dead
		? { text: 'This dataset’s description could not be used', act: 'Describe again', unused: true }
		: { text: 'This dataset is not described yet', act: 'Describe', unused: false };
}

/** The tables segment: how many tables the page reads, and when the newest of what it reads of them was written, which
 *  stays so until Refresh (`#lib/api/reading.ts`). A page read as of an older version says that moment beside it. */
export function tablesText(facts: {
	tables: Readonly<Record<string, TableAt>>;
	as_of?: DatasetFacts['as_of'];
}): string {
	const written = Object.values(facts.tables).map((at) => Date.parse(at.committed_at));
	const count = counted(written.length, 'table');
	return written.length === 0 || facts.as_of
		? count
		: `${count}, last written ${formatMoment(Math.max(...written))}`;
}

/** What a page read as of a version says of itself: the table and version its address names, and when that was. */
export function asOfText(asOf: Pick<AsOf, 'table' | 'version' | 'committed_at' | 'tag'>): string {
	const at =
		asOf.tag === null ? `version ${asOf.version}` : `tag “${asOf.tag}” (version ${asOf.version})`;
	return `As of ${formatMoment(asOf.committed_at)}: ${asOf.table} ${at}`;
}

/** Why a table is read at a version that was not its current one at the moment the page is read as of. */
export const UNMATCHED: Readonly<Record<AsOf['unmatched'][string], string>> = {
	later: 'first written later, so its first version is read',
	removed: 'its version of then was cleaned up, so the nearest left is read',
};

/** A table the page reads at one version whose store now holds a newer one. */
export interface NewerTable {
	table: string;
	read: number;
	latest: number;
	/** Whether it is another table now, made again under the name: its versions count from 1 again. */
	remade: boolean;
}

/** Whether `now`, a table's latest version, is newer than `read`, the one the page reads: a higher number, or a later
 *  commit of no higher one, which only a table made again holds. An answer from before the page read its version is
 *  neither. */
export function isNewer(now: TableAt, read: TableAt): boolean {
	return now.version > read.version || isRemade(now, read);
}

/** Whether `now` is of a table made again since `read`: a later commit under no higher a number. */
export function isRemade(now: TableAt, read: TableAt): boolean {
	return (
		now.version <= read.version && Date.parse(now.committed_at) > Date.parse(read.committed_at)
	);
}

/** The tables of `read` (the versions the page reads at) that `latest` (the versions the dataset reports now) holds a
 *  newer version of, by name. A table `latest` does not name (one the check did not reach) is not said to be newer. */
export function newerTables(
	read: Readonly<Record<string, TableAt>>,
	latest: Readonly<Record<string, TableAt>>,
): NewerTable[] {
	return Object.entries(read)
		.flatMap(([table, at]) => {
			const now = latest[table];
			return now !== undefined && isNewer(now, at)
				? [{ table, read: at.version, latest: now.version, remade: isRemade(now, at) }]
				: [];
		})
		.sort((a, b) => a.table.localeCompare(b.table));
}

/** The newer-version notice's words: the table by name when it is one. */
export function newerText(newer: readonly NewerTable[]): string {
	if (newer.length === 1 && newer[0]?.remade) return `${newer[0].table} was made again`;
	if (newer.length === 1) return `A newer version of ${newer[0]?.table} exists`;
	return `Newer versions of ${newer.length} tables exist`;
}

/** The notice when a read met a version that is gone: the table and the version by name; or, where the page's versions
 *  predate the table, that it is newer than the page. */
export function goneText(gone: GoneVersion): string {
	if (gone.tag !== undefined) return `${gone.table} has no tag “${gone.tag}” any more`;
	if (gone.version === null) return `${gone.table} is newer than this page`;
	return `Version ${gone.version} of ${gone.table} is gone`;
}
