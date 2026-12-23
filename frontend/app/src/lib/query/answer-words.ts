/** What the Query panel's footer says of an answer: which of its rows are shown, or how much of the graph it draws, and
 *  what of it a bound left out. Pure. */
import type { DrawnAnswer, QueryPage } from '#lib/api/query.api.ts';
import { counted, notesCut, range, type FooterFields } from '#lib/dock/panel-footer.ts';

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
			detail: `The query answers more: only its first ${total.toLocaleString()} rows are kept (${cut.bound}: ${cut.value}). Narrow it, or group its rows.`,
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
	/** The query returns no relationship, so the drawing shows those it has not asked for too (`viewer.services.drawn_answer`). */
	const every =
		answer.part.edges.length > 0 &&
		page.columns.every(({ graph }) => graph === null || graph.of === 'nodes');
	const left = [
		page.cut &&
			`The query answers more than the ${page.total.toLocaleString()} rows drawn (${page.cut.bound}: ${page.cut.value})`,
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
			...(every
				? [
						'Every relationship among these nodes is drawn. To draw only those the query matches, return them too, as in RETURN a, r, b.',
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
