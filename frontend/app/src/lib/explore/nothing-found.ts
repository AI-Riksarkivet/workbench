/**
 * What the Results panel says where it has nothing to list: that a selection has no rows, or that a search found none
 * and which other way of searching this dataset might, naming only what the dataset offers. Pure.
 */
import type { SearchSpec } from '@workbench/explorer-api';

export interface Nothing {
	title: string;
	/** What to know or try; null where there is nothing to add. */
	next: string | null;
}

/** Of a selection made in the graph or the atlas, `cut` saying why not every row of it was looked for. */
export function noRowsOf(selection: { of: 'atlas' | 'graph'; cut: string | null }): Nothing {
	const next =
		selection.cut !== null
			? `Not all were found: ${selection.cut}.`
			: selection.of === 'graph'
				? 'No row of this dataset mentions what you selected in the graph.'
				: null;
	return { title: 'No rows', next };
}

/** Of a search: `meaning` where the dataset has vectors of its text to search by and their model answers, `narrowed`
 *  where filters leave rows out, `besideTitles` the column a search by words reads where that leaves the titles out: the
 *  titles are what a reader sees in the list, so a word of one that is not found reads as a fault unless it is said. */
export function noHitsOf(
	spec: Pick<SearchSpec, 'mode' | 'fuzziness'>,
	offers: { meaning: boolean; narrowed: boolean; besideTitles: string | null },
): Nothing {
	const words = spec.mode === 'fts';
	const ways = [
		...(words && offers.meaning ? ['Vector, which matches by meaning'] : []),
		...((words || spec.mode === 'hybrid') && spec.fuzziness !== 2
			? ['a fuzzy match style under More, Settings']
			: []),
		...(offers.narrowed ? ['removing a filter'] : []),
	];
	const said = [
		...(words && offers.besideTitles !== null
			? [`Keyword searches “${offers.besideTitles}”, not the titles.`]
			: []),
		...(ways.length > 0
			? [`Try ${new Intl.ListFormat('en', { type: 'disjunction' }).format(ways)}.`]
			: []),
	];
	return { title: 'No results', next: said.length === 0 ? null : said.join(' ') };
}
