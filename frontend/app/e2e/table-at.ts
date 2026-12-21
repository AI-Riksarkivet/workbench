// A version of a mock table as the viewer names one (`workbench.lancekit.introspect.TableAt`): its number and when it was
// committed, a minute per version. A table made again (`made`, how often) commits its versions a day later, so the same
// number is another version. Shared by the mock and the specs that read what a request named.

export interface TableAt {
	version: number;
	committed_at: string;
}

export function tableAt(version: number, made = 0): TableAt {
	const committed = new Date(Date.UTC(2026, 11, 1 + made, 9, version)).toISOString();
	return { version, committed_at: committed.replace('.000Z', '.000001Z') };
}

/** `version` as a read names it: on `version=`, and after the table's name on `at=`. */
export function versionAt(version: number, made = 0): string {
	const at = tableAt(version, made);
	return `${at.version}@${at.committed_at}`;
}
