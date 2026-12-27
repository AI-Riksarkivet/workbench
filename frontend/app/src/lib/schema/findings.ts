/**
 * What a check of a dataset's keys and references found, in words (`viewer.services.integrity`): each fault as a
 * sentence, with the rows' filters that list what it counts, and the faults of each column, which its card and the list
 * mark it with. A count of a sample is said as one, and nothing found in a sample is not said to be nothing there. Pure, so
 * each wording is held by its unit test.
 */
import type { Finding, IntegrityReport } from '#lib/api/datasets.api.ts';
import type { RowFilter } from '@workbench/explorer-api/row-filters';
import { counted } from '#lib/dock/panel-footer.ts';

/** One thing wrong, and the filters whose rows it is about; null where no filter lists them. */
export interface Fault {
	text: string;
	filters: RowFilter[] | null;
	/** The columns it is marked on. */
	columns: string[];
}

const agree = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The faults of `finding`, the nulls of a key first. A reference that names nothing is no fault: {@link namesNone}. */
export function faultsOf(finding: Finding): Fault[] {
	const faults: Fault[] = [];
	if (finding.kind === 'key')
		for (const [column, rows] of Object.entries(finding.nulls))
			if (rows > 0)
				faults.push({
					text: `${counted(rows, 'row')} ${agree(rows, 'has', 'have')} no ${column}`,
					filters: [{ column, op: 'is_null' }],
					columns: [column],
				});
	const { keys, bad_rows: rows } = finding;
	if (keys !== null && rows !== null && keys > 0)
		faults.push({
			text:
				finding.kind === 'key'
					? `${counted(keys, 'key')} ${agree(keys, 'is', 'are')} held by more than one row, ${counted(rows, 'row')} in all`
					: `${counted(rows, 'row')} ${agree(rows, 'names', 'name')} ${counted(keys, 'value')} that ${agree(keys, 'is', 'are')} not in ${finding.references}`,
			filters: null,
			columns: finding.columns,
		});
	return faults;
}

/** How many of a reference's rows name nothing, which a dataset may mean: said, and not counted as a fault. */
export function namesNone(finding: Finding): { text: string; filters: RowFilter[] }[] {
	if (finding.kind === 'key') return [];
	return Object.entries(finding.nulls)
		.filter(([, rows]) => rows > 0)
		.map(([column, rows]) => ({
			text: `${counted(rows, 'row')} ${agree(rows, 'has', 'have')} no ${column}, so ${agree(rows, 'names', 'name')} nothing`,
			filters: [{ column, op: 'is_null' as const }],
		}));
}

/** Whether the whole of `finding` was read and there is nothing to say of it but that it is as it should be. */
export const isSound = (finding: Finding): boolean =>
	finding.unchecked === null &&
	!finding.sampled &&
	finding.stopped === null &&
	faultsOf(finding).length === 0 &&
	namesNone(finding).length === 0;

/** What a finding with no fault says that is not {@link isSound}, as far as what was read tells. */
export function soundText(finding: Finding): string {
	if (finding.kind === 'key')
		return 'No key was found twice in the rows read. There may be one in the rest.';
	return finding.sampled || finding.stopped !== null
		? `Every row read names a row of ${finding.references}. The rest were not read.`
		: `Every row that names one names a row of ${finding.references}.`;
}

/** What of the table was read, where it is not all of it. */
export function readText(finding: Finding): string | null {
	const read = `${finding.read.toLocaleString()} of ${counted(finding.rows, 'row')}`;
	if (finding.stopped !== null) return `${read} read: ${finding.stopped}`;
	return finding.sampled ? `Counted in a sample: ${read}, spread evenly over the table` : null;
}

/** The filters that list an example's rows. */
export const exampleFilters = (values: Readonly<Record<string, string>>): RowFilter[] =>
	Object.entries(values).map(([column, value]) => ({ column, op: 'eq', value }));

/** What `finding` is of: "doc_id, chunk_id", or "doc_id → documents.doc_id". */
export function findingName(finding: Finding): string {
	const own = finding.columns.join(', ');
	return finding.references === null
		? own
		: `${own} → ${finding.references}.${finding.referenced_columns.join(', ')}`;
}

/** The report in one line: how many of what it checked hold faults, and how many it could not check. */
export function reportText(report: IntegrityReport): string {
	const unchecked = report.findings.filter((f) => f.unchecked !== null).length;
	const broken = report.findings.filter((f) => faultsOf(f).length > 0).length;
	const checked = report.findings.length - unchecked;
	const of = counted(checked, 'key or reference', 'keys and references');
	const sampled = report.findings.some((f) => f.sampled || f.stopped !== null);
	const found =
		broken > 0
			? `Faults in ${broken.toLocaleString()} of ${of}`
			: checked > 0
				? `No fault found in ${of}`
				: 'Nothing could be checked';
	return `${found}${sampled ? ', from part of the rows' : ''}${unchecked > 0 && checked > 0 ? `; ${unchecked.toLocaleString()} not checked` : ''}`;
}

/** The faults to mark on each column, by its table. */
export function columnFaults(report: IntegrityReport): ReadonlyMap<string, readonly string[]> {
	const out = new Map<string, string[]>();
	for (const finding of report.findings)
		for (const fault of faultsOf(finding))
			for (const column of fault.columns) {
				const at = `${finding.table}.${column}`;
				out.set(at, [...(out.get(at) ?? []), fault.text]);
			}
	return out;
}
