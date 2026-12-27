/**
 * What the dataset's map lights, and what is said of it: every point whose item the words searched for find and the
 * filters admit, as the viewer finds them (`GET /api/atlas/matches`), whatever Results has listed of them; the items of a
 * selection made in the graph or named by a query's answer; or, for a search that ranks items by closeness and so has no
 * every match, the results themselves.
 */
import { untrack } from 'svelte';
import type { AtlasState } from '@workbench/atlas';
import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
import { atlasMatches, type MatchAsked } from '#lib/api/atlas.api.ts';
import type { RowIds } from '#lib/api/row-ids.ts';
import { bothCuts, type Cut } from '#lib/dock/panel-footer.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import { itemsTable } from '#lib/explore/filters/item-columns.ts';
import { heldWords, rowKeysOf } from '#lib/explore/utils.ts';

/** What the panel says of what is lit. */
export interface Lit {
	/** Every match, counted by the viewer; null where what is lit is a list's. */
	matches: { matched: number; total: number } | null;
	/** Another match is being found; what was lit stays until it is. */
	finding: boolean;
	/** What a match does, where that is not said by the word. */
	does: string | undefined;
	/** What of what was asked for is not lit. */
	cut: Cut | null;
	failure: { error: unknown; again: () => void } | null;
	ms: number | null;
}

const RANKED: Cut = {
	text: 'Only the results are lit',
	detail:
		'This search ranks items by how close they are, so none of them is a match and none is not: the map lights the results listed. Search by Keyword, or filter with no search, to light every match.',
};
const LISTED: Cut = {
	text: 'Only the rows listed are lit',
	detail:
		'This map is drawn from another table than the dataset’s items, so of a selection it lights the rows that Results lists.',
};

/** Whether what is searched ranks items by how close they are, so that none is a match and none is not. */
function isRanked(): boolean {
	const { q, image, mode } = explore.spec;
	return !!image || (q.trim() !== '' && mode !== 'fts');
}

/** The match the map's space `space` lights, as asked of the viewer; null where what is searched has none, or nothing is
 *  searched. */
export function matchAsked(space: string): MatchAsked | null {
	const { spec, filters, mapSelection, dataset } = explore;
	if (dataset === null || (mapSelection !== null && mapSelection.of !== 'atlas')) return null;
	const q = spec.q.trim();
	if (isRanked() || (q === '' && filters.length === 0)) return null;
	return {
		dataset,
		space,
		table: spec.table ?? activeTable(),
		q,
		phrase: spec.phrase ?? false,
		fuzziness: spec.fuzziness ?? 0,
		filters: $state.snapshot(filters) as MatchAsked['filters'],
	};
}

export class LitMap {
	readonly #map: AtlasState;
	readonly #space: () => string;
	/** The space the map's filter was last set on: what one lights says nothing of another's points. */
	#litOn: string | null = null;

	/** Light `map` as it shows the space `space`, as long as the component that makes this is drawn. */
	constructor(map: AtlasState, space: () => string) {
		this.#map = map;
		this.#space = space;
		$effect(() => this.#light());
		$effect(() => {
			const failed = this.#read?.error;
			if (failed) untrack(() => explore.letGoOfRefused(failed));
		});
	}

	readonly #asked = $derived.by(() => matchAsked(this.#space()));
	readonly #read = $derived(this.#asked === null ? null : atlasMatches(this.#asked));

	readonly said = $derived.by((): Lit | null => {
		const read = this.#read;
		if (read !== null) {
			const found: RowIds | undefined = read.error ? undefined : read.current;
			return {
				matches: found ? { matched: found.matched, total: found.total } : null,
				finding: found === undefined && !read.error,
				does: heldWords(explore.spec) ?? undefined,
				cut: null,
				failure: read.error ? { error: read.error, again: () => void read.refresh() } : null,
				ms: read.ms,
			};
		}
		const selection = explore.mapSelection?.of === 'atlas' ? null : explore.mapSelection;
		if (selection === null && (explore.browsing || !isRanked())) return null;
		// A search or a selection that could not be read lights nothing, and Results says why.
		if (explore.error !== null && explore.hits.length === 0) return null;
		return {
			matches: null,
			does: undefined,
			finding: explore.loadingHits,
			cut: selection === null ? RANKED : bothCuts(selection.cut, this.#byRow ? null : LISTED),
			failure: null,
			ms: null,
		};
	});

	/** Whether the map's points are the items' own rows, which a selection names. */
	get #byRow(): boolean {
		const view = activeView();
		return view.atlasSpace(this.#space())?.table === itemsTable(view, activeTable());
	}

	#light(): void {
		const [map, space, said] = [this.#map, this.#space(), this.said];
		if (said === null || said.failure !== null || (said.finding && this.#litOn !== space)) {
			this.#litOn = null;
			untrack(() => map.clearFilter());
			return;
		}
		if (said.finding) return;
		this.#litOn = space;
		const found = this.#read?.current;
		const listed = explore.mapSelection?.of === 'atlas' ? null : explore.mapSelection;
		if (found) untrack(() => map.setFilterRows(found.tester()));
		else if (listed !== null && this.#byRow) {
			const rowids = new Set(listed.rowids);
			untrack(() => map.setFilterRows((rowid) => rowids.has(rowid)));
		} else {
			const keys = rowKeysOf(explore.hits);
			untrack(() => map.setFilter(keys));
		}
	}
}
