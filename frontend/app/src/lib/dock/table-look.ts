/**
 * How every table a panel lists is drawn (a plain table's rows, a search's hits, the documents browsed): one head, one
 * row, one cell, so the lists of a dataset's page read as one thing. A row is one line of 32 pixels unless its text is
 * wrapped; the head and the first column stay as the rest scrolls; the row open is told by a tint and a bar at its left.
 */

/** The table itself: separate borders, since a sticky cell's own border scrolls away with collapsed ones. */
export const TABLE = 'w-full border-separate border-spacing-0 text-xs';

export const HEAD_CELL =
	'group/head bg-card text-muted-foreground border-border-strong sticky top-0 z-10 h-8 border-b px-3 text-left align-middle font-normal whitespace-nowrap';

export const CELL = 'border-border h-8 border-b px-3 py-1 align-middle';

/** The first column, kept in sight as the others scroll under it. */
export const FIRST_HEAD = 'left-0 z-20';
export const FIRST_CELL =
	'bg-card group-hover/row:bg-accent group-aria-selected/row:bg-secondary sticky left-0 z-[1]';

/** A row that opens; `open` is the one open now. */
export const rowLook = (open: boolean): string =>
	[
		'group/row focus-visible:[&>td]:shadow-[inset_0_1px_0_0_var(--ring),inset_0_-1px_0_0_var(--ring)] cursor-pointer outline-none',
		open
			? '[&>td]:bg-secondary [&>td]:text-secondary-foreground [&>td:first-child]:shadow-[inset_2px_0_0_0_var(--primary)]'
			: 'hover:[&>td]:bg-accent',
	].join(' ');
