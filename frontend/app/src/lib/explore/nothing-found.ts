/**
 * What the Results panel says where it has nothing to list: that a selection has no rows, or that a search found none
 * and which other way of searching this dataset might, naming only what the dataset offers. Pure.
 */
import { counted } from '#lib/dock/panel-footer.ts';
import type { SearchSpec } from '@workbench/explorer-api';

export interface Nothing {
	title: string;
	/** What to know or try; null where there is nothing to add. */
	next: string | null;
}

/** Of a selection made in the graph or the atlas, or named by a query's answer, `cut` saying why not every row of it was looked for. */
export function noRowsOf(selection: {
	of: 'atlas' | 'graph' | 'query';
	found: number;
	cut: { detail: string } | null;
}): Nothing {
	if (selection.found > 0)
		return {
			title: 'No rows',
			next:
				selection.found === 1
					? 'The one row found does not meet the filters.'
					: `None of the ${counted(selection.found, 'row')} meets the filters.`,
		};
	const next =
		selection.cut !== null
			? selection.cut.detail
			: selection.of === 'graph'
				? 'No row of this dataset mentions what you selected in the graph.'
				: null;
	return { title: 'No rows', next };
}

/** Of a search: `meaning` where the dataset has vectors of its text to search by and their model answers, `narrowed`
 *  where filters leave rows out, `untitled` where a search by words leaves the titles out: they are what a reader sees
 *  in the list, so a word of one that is not found reads as a fault unless it is said. With no words typed (a filter
 *  alone), nothing about words is said. */
export function noHitsOf(
	spec: Pick<SearchSpec, 'q' | 'mode' | 'fuzziness'>,
	offers: { meaning: boolean; narrowed: boolean; untitled: boolean },
): Nothing {
	const typed = spec.q.trim() !== '';
	const words = typed && spec.mode === 'fts';
	const ways = [
		...(words && offers.meaning ? ['Vector, which matches by meaning'] : []),
		...((words || (typed && spec.mode === 'hybrid')) && spec.fuzziness !== 2
			? ['a fuzzy match style under More, Settings']
			: []),
		...(offers.narrowed ? ['removing a filter'] : []),
	];
	const said = [
		...(words && offers.untitled ? ['Keyword reads the text, not the titles.'] : []),
		...(ways.length > 0
			? [`Try ${[ways.slice(0, -1).join(', '), ways.at(-1)].filter(Boolean).join(', or ')}.`]
			: []),
	];
	return { title: 'No results', next: said.length === 0 ? null : said.join(' ') };
}
