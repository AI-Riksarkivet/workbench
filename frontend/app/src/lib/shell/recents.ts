/**
 * The datasets and projects the person opened lately in this browser, which the sidebar's switcher offers: a memory of
 * where they went, never a grant and never a read of its own. An entry that no longer opens, or that they may no
 * longer read, is navigated to as any address is, and its page says what it says.
 *
 * Kept in `localStorage` beside the rail's own choices, under the person's key (`sidebar-memory.ts`'s `railKey`), one
 * key per kind. Every access is guarded: where storage is refused, or a stored value is not a list of entries, the
 * list starts empty and nothing breaks.
 */

/** How many of each kind are kept. */
const RECENT_BOUND = 8;

/** The two kinds of place the switcher remembers. */
export type RecentKind = 'datasets' | 'projects';

/** One place opened: its id, and the name it was shown by then. */
export interface Recent {
	id: string;
	name: string;
}

/** `list` with `entry` first and its earlier visit dropped, at most `bound` long. */
export function visited(
	list: readonly Recent[],
	entry: Recent,
	bound: number = RECENT_BOUND,
): Recent[] {
	return [entry, ...list.filter((r) => r.id !== entry.id)].slice(0, bound);
}

const isRecent = (value: unknown): value is Recent =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as Record<string, unknown>)['id'] === 'string' &&
	typeof (value as Record<string, unknown>)['name'] === 'string';

/** The entries a stored value holds: what is not an entry is left out, and a value that is not a list holds none. */
export function parseRecents(raw: string | null): Recent[] {
	if (raw === null) return [];
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(value)) return [];
	return value
		.filter(isRecent)
		.reduce<Recent[]>((kept, r) => (kept.some((k) => k.id === r.id) ? kept : [...kept, r]), [])
		.slice(0, RECENT_BOUND)
		.map(({ id, name }) => ({ id, name }));
}

const keyOf = (key: string, kind: RecentKind): string => `${key}:recent-${kind}`;

/** The remembered places of `kind`, most recent first. */
export function readRecents(
	key: string,
	kind: RecentKind,
	storage: () => Storage = () => localStorage,
): Recent[] {
	try {
		return parseRecents(storage().getItem(keyOf(key, kind)));
	} catch {
		return [];
	}
}

/** Remember `list` as the places of `kind`; a refused write is forgotten with the page. */
export function writeRecents(
	key: string,
	kind: RecentKind,
	list: readonly Recent[],
	storage: () => Storage = () => localStorage,
): void {
	try {
		storage().setItem(keyOf(key, kind), JSON.stringify(list));
	} catch {
		// Storage refused (a private window, blocked site data, a full quota): the list lasts the page.
	}
}

/** Remember a visit to `entry`, merged into what storage holds NOW (another tab may have written since this one
 *  read), and answer the list as stored. */
export function rememberVisit(
	key: string,
	kind: RecentKind,
	entry: Recent,
	storage: () => Storage = () => localStorage,
): Recent[] {
	const next = visited(readRecents(key, kind, storage), entry);
	writeRecents(key, kind, next, storage);
	return next;
}

/** Forget `id` (a place the person may no longer open), from what storage holds now, and answer the list as stored. */
export function forgetVisit(
	key: string,
	kind: RecentKind,
	id: string,
	storage: () => Storage = () => localStorage,
): Recent[] {
	const next = readRecents(key, kind, storage).filter((r) => r.id !== id);
	writeRecents(key, kind, next, storage);
	return next;
}
