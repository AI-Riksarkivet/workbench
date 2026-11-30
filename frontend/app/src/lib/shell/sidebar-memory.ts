/**
 * Whether the person keeps the sidebar open, remembered per browser and per kind of page: on a canvas (a dataset's
 * dock, a task), which wants the width and starts the rail as icons, and on every other page, which starts it open.
 * A choice made on one kind holds on every page of that kind and leaves the other's start alone. It is a convenience
 * of the viewer's own, in `localStorage` under a per-person key like the dock's layout (`#lib/dock/store.ts`'s
 * `personKey`), the anonymous key where nobody signs in. Every access is guarded: where storage is refused, or no key
 * can be made, the rail starts as the page's kind says and nothing is remembered.
 *
 * The key is made where the app's first load runs (it hashes the person's id, which is asynchronous), so the shell
 * reads the choice synchronously as it first renders, and the rail is drawn as the person left it from the first
 * paint.
 */
import { personKey } from '#lib/dock/store.ts';

const PREFIX = 'workbench-rail:';

/** The two kinds of page whose rail is remembered apart. */
export type RailKind = 'canvas' | 'page';

/** The key the person's choices are kept under, or null where none can be made. */
export async function railKey(principal: string | null): Promise<string | null> {
	try {
		return await personKey(PREFIX, principal);
	} catch {
		return null;
	}
}

/** The remembered choice on `kind` of page: open, collapsed, or null when nothing is remembered. */
export function rememberedOpen(
	key: string,
	kind: RailKind,
	storage: () => Storage = () => localStorage,
): boolean | null {
	try {
		const value = storage().getItem(`${key}:${kind}`);
		return value === 'open' ? true : value === 'collapsed' ? false : null;
	} catch {
		return null;
	}
}

/** Remember the person's choice on `kind` of page; a refused write is forgotten with the page. */
export function rememberOpen(
	key: string,
	kind: RailKind,
	open: boolean,
	storage: () => Storage = () => localStorage,
): void {
	try {
		storage().setItem(`${key}:${kind}`, open ? 'open' : 'collapsed');
	} catch {
		// Storage refused (a private window, blocked site data, a full quota): the choice lasts the page.
	}
}
