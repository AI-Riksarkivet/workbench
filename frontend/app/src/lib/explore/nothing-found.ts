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
 *  where filters leave rows out. */
export function noHitsOf(
	spec: Pick<SearchSpec, 'mode' | 'fuzziness'>,
	offers: { meaning: boolean; narrowed: boolean },
): Nothing {
	const words = spec.mode === 'fts';
	const ways = [
		...(words && offers.meaning ? ['Vector, which matches by meaning'] : []),
		...((words || spec.mode === 'hybrid') && spec.fuzziness !== 2
			? ['a fuzzy match style under More, Settings']
			: []),
		...(offers.narrowed ? ['removing a filter'] : []),
	];
	return {
		title: 'No results',
		next:
			ways.length === 0
				? null
				: `Try ${new Intl.ListFormat('en', { type: 'disjunction' }).format(ways)}.`,
	};
}
