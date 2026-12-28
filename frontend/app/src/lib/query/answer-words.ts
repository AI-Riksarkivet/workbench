/** What the Query panel's footer says of an answer: which of its rows are shown, or how much of the graph it draws, and
 *  what of it a bound left out. Pure. */
import type { AnsweredItems, DrawnAnswer, QueryPage } from '#lib/api/query.api.ts';
import { counted } from '#lib/words.ts';
import { bothCuts, notesCut, range, type Cut, type FooterFields } from '#lib/dock/panel-footer.ts';

type Said = Required<Pick<FooterFields, 'shown' | 'cut' | 'notes'>>;

/** Of a page of its rows. */
export function rowsFooter({ total, offset, rows, cut, left_out, ordered }: QueryPage): Said {
	const unordered =
		cut === null
			? 'The query names no order, so its rows stand in the order of their columns.'
			: 'The query names no order, so which rows were kept is the engine’s choice. An ORDER BY decides it.';
	return {
		shown: range(offset + 1, offset + rows.length, total, total === 1 ? 'row' : 'rows'),
		cut: cut && {
			text: `Cut: ${cut.bound}, ${cut.value}`,
			detail: `The query answers more: only its first ${total === 1 ? 'row is' : `${total.toLocaleString()} rows are`} kept (${cut.bound}: ${cut.value}). Narrow it, or group its rows.`,
		},
		notes: [
			...(left_out.length > 0 ? [`Left out, since they hold media: ${left_out.join(', ')}.`] : []),
			...(!ordered && total > 1 ? [unordered] : []),
		],
	};
}

/** Of what it draws, `drawn` in words. */
export function drawnFooter(answer: DrawnAnswer, page: QueryPage, drawn: string): Said {
	const nodes = answer.part.nodes.length;
	const held = answer.named - answer.missing;
	const passages = answer.passages.length + answer.more;
	const left = [
		page.cut &&
			`The query answers more than the ${counted(page.total, 'row')} drawn (${page.cut.bound}: ${page.cut.value})`,
		held > nodes &&
			`The first ${nodes.toLocaleString()} of the ${held.toLocaleString()} nodes it names are drawn`,
		answer.missing > 0 &&
			`${answer.missing.toLocaleString()} of the nodes it names are not in the graph as it was read`,
		answer.cut !== null && `Not all of the graph was read: ${answer.cut}`,
	].filter((said) => typeof said === 'string');
	return {
		shown: drawn,
		cut: notesCut(left),
		notes: [
			...(answer.every && answer.part.edges.length > 0
				? [
						'Every relationship among these nodes is drawn, as the query returns none between them. To draw only those it matches, return them too, as in RETURN a, r, b.',
					]
				: []),
			...(passages > 0
				? [
						`The ${counted(passages, 'passage')} it names are not drawn: its rows are listed by them.`,
					]
				: []),
		],
	};
}

/** What the items an answer names, shown on the map and listed, leave out of what the query asks; null for nothing. */
export const itemsLeftOut = ({ named, missing, cut }: Omit<AnsweredItems, 'rowids'>): Cut | null =>
	bothCuts(
		cut && {
			text: `Cut: ${cut.bound}, ${cut.value}`,
			detail: `The query answers more rows than are kept (${cut.bound}: ${cut.value}), so items it names past them are not shown. Narrow it, or order its rows by what matters most.`,
		},
		missing === 0
			? null
			: {
					text: `${missing.toLocaleString()} not in this dataset`,
					detail: `Of the ${counted(named, 'item')} the answer names, ${missing.toLocaleString()} ${missing === 1 ? 'is' : 'are'} not in this dataset’s table of items.`,
				},
	);
