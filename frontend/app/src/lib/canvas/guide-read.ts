/**
 * Which projects' labeling guides a person has been shown in this browser, so a guide opens by itself once and is asked
 * for after that. Under a per-person key (`#lib/person-key.ts`), since two people of one browser are each new to a
 * project once. At most `MOST_PROJECTS`, the one shown longest ago dropped first. Where storage is refused, a guide is
 * shown once a page life.
 */
import { personKey } from '#lib/person-key.ts';

const PREFIX = 'workbench-guide-shown:';
const MOST_PROJECTS = 200;

/** What this page has shown, whatever storage takes. */
const shownHere = new Set<string>();

function kept(raw: string | null): string[] {
	try {
		const value: unknown = JSON.parse(raw ?? '[]');
		return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
	} catch {
		return [];
	}
}

/** Whether `project`'s guide is shown to `person` for the first time; it counts as shown from now on. */
export async function firstShowing(person: string | null, project: string): Promise<boolean> {
	const here = `${person ?? ''} ${project}`;
	if (shownHere.has(here)) return false;
	shownHere.add(here);
	try {
		const key = await personKey(PREFIX, person);
		const before = kept(localStorage.getItem(key));
		if (before.includes(project)) return false;
		localStorage.setItem(key, JSON.stringify([project, ...before].slice(0, MOST_PROJECTS)));
	} catch {
		// Storage refused (a private window, blocked site data), or no hash to key by: what this page has shown stands.
	}
	return true;
}
