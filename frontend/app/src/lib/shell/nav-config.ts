import type { Database } from '@lucide/svelte';

/** All lucide icons share one component signature, so any icon's type fits. */
export type IconComponent = typeof Database;

/** One entry of the reader's activity log, as the bell renders it: a write the app sent and its
 *  outcome. Declared structurally, so the app's own store satisfies it without importing from here.
 *  A failure's `status` is the HTTP status the door answered (0: unreachable), or `null` when the
 *  write failed before any answer. */
export type ActivityEntryLike = { id: string; label: string; at: number } & (
	| { ok: true }
	| { ok: false; status: number | null; detail: string }
);

/** What the app hands the shell to light up the navbar's bell: the reader's own activity, newest
 *  first, which the app keeps. The shell never stores it; opening the panel and clearing the log come
 *  back through the callbacks. */
export type ActivityFeed = {
	entries: readonly ActivityEntryLike[];
	/** Entries recorded since the panel was last opened. */
	unread: number;
	/** The panel opened: the app marks every entry seen. */
	onopen?: () => void;
	/** The reader asked to clear the log. */
	onclear?: () => void;
};

/** One row of the sidebar: one of the two halves of the product, or one of the open object's panels or screens. */
export type PageNavLeaf = {
	title: string;
	/** ABSOLUTE, domain-relative href (e.g. /catalog/tables), query included. */
	href: string;
	/** What a plain click on the row does instead of navigating, on a row that acts on the page it is on (brings a
	 *  dataset's panel in front). Its `href` is still the address that act leads to, so a new tab or a copied link
	 *  opens the same. */
	onselect?: () => void;
	/** Active predicate vs the FULL pathname. A row whose activity is not in the path (a panel shown) answers from
	 *  what the page told the nav. */
	match: (p: string) => boolean;
	/** What `aria-current` says on an active row: `page` (the default) for the page itself, `true` for one of several
	 *  things current on it (each panel shown) or for the half of the product the page is in. */
	current?: 'page' | 'true';
	/** How an active row is marked: the sidebar's fill (the default), for where the reader is; or `quiet`, the bar
	 *  alone, for one of several things current on the page (each panel in front). */
	mark?: 'quiet';
	/** The row's identity among its siblings. Defaults to the title. */
	key?: string;
	/** The row's own icon: no two rows of one list share one, since the icons are all the rail shows collapsed. */
	icon: IconComponent;
	/** What it is for, in a few words: said in the row's tooltip, in the command palette and where the halves are offered. */
	about?: string;
	/** WHY this row cannot be opened by the current identity — one plain sentence, or absent when it can.
	 *
	 *  A leaf carrying this renders DISABLED rather than being dropped: a missing row reads as a product without the
	 *  feature, while a disabled one says who may open it. The reason is the row's description and what its tooltip
	 *  says, on a hover and on the keyboard's focus. It is not the door: the route's own guard refuses regardless, and a
	 *  disabled row cannot navigate. */
	unavailable?: string;
};

/** How long the pointer rests on a part of the sidebar before its tooltip opens, in milliseconds, where the tooltip
 *  would lie over something the pointer may be on its way to. */
export const REST_MS = 600;

/** What `aria-current` says on `leaf` at `pathname`: only an active row says anything. */
export const currentOf = (leaf: PageNavLeaf, pathname: string): 'page' | 'true' | undefined =>
	leaf.match(pathname) ? (leaf.current ?? 'page') : undefined;

/** One place the switcher offers: an object opened lately, by the name it was shown by, its id the tooltip. */
export type PageNavPlace = {
	key: string;
	name: string;
	/** What the place is besides its name (a dataset's source), said beside it in the list. */
	detail?: string;
	title: string;
	href: string;
};

/** The switcher of the object a half of the product is about (a dataset, a project): the one open, and the ones
 *  opened lately in this browser, each navigated to when chosen. */
export type PageNavSwitcher = {
	/** What it switches (`Dataset`): the combobox's name. */
	label: string;
	icon: IconComponent;
	/** The object open now, or null on a page of no object (the list itself): its name, what it is besides (a
	 *  dataset's source) and its id. */
	chosen: { name: string; detail?: string; title: string } | null;
	/** What the switcher says when nothing is chosen (`Choose a dataset`). */
	placeholder: string;
	/** The name of its search field (`Search recent datasets`). */
	search: string;
	/** What a row is, for the count its search field's live region says. */
	noun: { one: string; other: string };
	/** The places opened lately, most recent first. */
	recents: readonly PageNavPlace[];
	/** What the list says when no place was opened yet. */
	empty: string;
	/** What it says when none matches the search. */
	unmatched: string;
	/** The way to the whole list (`All datasets`). */
	all: { title: string; href: string };
};

/** The sidebar, on three levels: the halves of the product, the switcher of the object the half is about, and that
 *  object's panels or screens. */
export type PageNav = {
	/** The halves of the product, under their list's name. */
	halves: { label: string; items: PageNavLeaf[] };
	switcher: PageNavSwitcher | null;
	rows: PageNavRows | null;
};

/** The open object's rows: what they are together (`Panels`, `Screens`), and the lists they stand in, each under its
 *  heading. */
export type PageNavRows = {
	label: string;
	groups: readonly { label: string; items: PageNavLeaf[] }[];
};

/** The navbar profile identity — populated from the OIDC session. */
export type NavUser = { name: string; email?: string; initials?: string };
