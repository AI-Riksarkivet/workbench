/**
 * What a panel's footer says, in words (the glossary's Panel footer): what the panel shows, what a bound or a sample
 * left out of it, how long the read that produced it took where that was slow, and the one action on what it lists or
 * selects. Pure, so every panel says each of them the same way and each wording is held by its unit test;
 * `PanelFrame.svelte` draws them.
 */

/** What a bound or a sample left out: the few words the line holds, and the whole of it, shown on hover and focus. */
export interface Cut {
	text: string;
	detail: string;
}

/** The footer's fields. `shown`: what the panel shows, null while it has nothing to count. `cut`: what was left out.
 *  `notes`: what the reader should know of what is shown that is not something left out (how it was placed, what was
 *  put where), each a sentence. `ms`: how long the read that produced what is shown took, from its request to its
 *  answer parsed; null when no read produced it. `settling`: what is shown is still arriving (a map's chunks), so the
 *  count is drawn as it goes but announced only once it settles. */
export interface FooterFields {
	shown?: string | null;
	cut?: Cut | null;
	notes?: readonly string[];
	ms?: number | null;
	settling?: boolean;
}

/** `n` things, the noun agreeing with the number: "1 row", "12,430 rows". */
export function counted(n: number, one: string, other = `${one}s`): string {
	return `${n.toLocaleString()} ${n === 1 ? one : other}`;
}

/** How many of all there are match, as a map lights them: "20,412 of 145,175 match", or what a match does where that is
 *  said otherwise: "2,993 of 145,175 hold any of these words". */
export const matching = (
	{ matched, total }: { matched: number; total: number },
	does = 'match',
): string => `${matched.toLocaleString()} of ${total.toLocaleString()} ${does}`;

/** How many of the rows a selection found it lists: "12 of 529 rows meet the filters", and of the map's, which the words
 *  searched for narrow too, "12 of 529 selected rows match". */
export function meeting({
	of,
	points,
	found,
}: {
	of: 'atlas' | 'graph' | 'query';
	points: number;
	found: number;
}): string {
	const one = points === 1;
	return of === 'atlas'
		? `${points.toLocaleString()} of ${counted(found, 'selected row')} ${one ? 'matches' : 'match'}`
		: `${points.toLocaleString()} of ${counted(found, 'row')} ${one ? 'meets' : 'meet'} the filters`;
}

/** A page of `total` things, by the positions of its first and last: "1–50 of 12,430 rows". `things` is the plural. */
export function range(first: number, last: number, total: number, things: string): string {
	if (total === 0) return `0 ${things}`;
	return `${first.toLocaleString()}–${last.toLocaleString()} of ${total.toLocaleString()} ${things}`;
}

/** A page of things no one counted, by the positions of its first and last, more of them following: "1–50 shown, more rows follow",
 *  as {@link range} says a counted one. */
export function rangeOfMore(first: number, last: number, things: string): string {
	return `${first.toLocaleString()}–${last.toLocaleString()} shown, more ${things} follow`;
}

/** Why the rows a filter admits are not counted. */
export const UNCOUNTED: Cut = {
	text: 'Not counted',
	detail:
		'Counting every row these filters admit would read the whole of a large column, so the table is read as far as this page. An index on the column would let it be counted.',
};

/** How long a read took, at the precision a person reads it: "42 ms", "1.2 s", "12 s". */
export function readTime(ms: number): string {
	if (ms < 1) return '<1 ms';
	if (ms < 999.5) return `${Math.round(ms)} ms`;
	if (ms < 9950) return `${(ms / 1000).toFixed(1)} s`;
	return `${Math.round(ms / 1000)} s`;
}

/** From how long a read took it is worth saying, ms: one under it kept nobody waiting. */
const SLOW_MS = 1_000;

/** How long a read took, where it was slow; null for a quick one, and where none was made. */
export function slowTime(ms: number | null): string | null {
	return ms === null || ms < SLOW_MS ? null : readTime(ms);
}

/** What a derived read of a table saw (the viewer's `extent`): how many of its rows it read, whether it thinned them
 *  evenly, and the bound that stopped it, if one did. */
export interface ReadExtent {
	total: number;
	read: number;
	sampled: boolean;
	cut: string | null;
}

/** What a derived read left out, or null when it read the whole table. */
export function extentCut(extent: ReadExtent): Cut | null {
	if (!extent.sampled && extent.cut === null) return null;
	const read = extent.read.toLocaleString();
	const total = extent.total.toLocaleString();
	if (extent.cut === null)
		return {
			text: `Sample of ${read} of ${total} rows`,
			detail: `Built from an evenly spaced sample of ${read} of the table’s ${total} rows.`,
		};
	return {
		text: `${read} of ${total} rows read: ${extent.cut}`,
		detail: `Built from ${read} of the table’s ${total} rows: ${extent.cut}.`,
	};
}

/** Several things a read left out, as one line; null when there are none. */
export function notesCut(notes: readonly string[]): Cut | null {
	if (notes.length === 0) return null;
	return { text: notes.join(' · '), detail: notes.map((note) => `${note}.`).join(' ') };
}

/** What a list of a selection holds when the selection is larger than what is listed of it: "The first 1,000 of 1,200
 *  selected are listed", and what a send of it takes (`sendCap`, the most one send takes); null when all of it is. */
export function selectionListed(listed: number, selected: number, sendCap: number): Cut | null {
	if (selected <= listed) return null;
	const sent =
		selected > sendCap
			? `One send takes at most ${counted(sendCap, 'item')}, so narrow the selection to ${sendCap.toLocaleString()} to send it.`
			: 'The whole selection is what is sent.';
	return {
		text: `The first ${listed.toLocaleString()} of ${selected.toLocaleString()} selected are listed`,
		detail: `The selection holds ${counted(selected, 'point')}; its first ${listed.toLocaleString()} rows are read and listed. ${sent}`,
	};
}

/** Two things left out, as one: the line names both, the detail says each. */
export function bothCuts(a: Cut | null, b: Cut | null): Cut | null {
	if (a === null || b === null) return a ?? b;
	return { text: `${a.text} · ${b.text}`, detail: `${a.detail} ${b.detail}` };
}

/** What a selection made in the graph lacks, as the list of it and the map it lights both say. */
export const selectionCut = (cut: string | null): Cut | null =>
	cut === null ? null : { text: 'Some rows may be missing', detail: `Not all were found: ${cut}.` };

/** The send action's words, with the count it sends; with nothing to send, the action alone. */
export function sendLabel(n: number): string {
	return n === 0 ? 'Send to a project' : `Send ${counted(n, 'item')} to a project`;
}

/** The same, short, for a footer too narrow for the whole: "Send 20 items", or "Send". */
export function sendShort(n: number): string {
	return n === 0 ? 'Send' : `Send ${counted(n, 'item')}`;
}
