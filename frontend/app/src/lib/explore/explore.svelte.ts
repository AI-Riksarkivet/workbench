/**
 * Exploring one dataset: the search the reader ran (words or a picture, or none) and its filters, its hits and their
 * paging, the documents browsed before any search, or the rows the filters alone find, the item open in the player, and
 * how the results are laid out.
 *
 * A module and not a panel's state, because the dock renders only a group's active tab and remounts a
 * panel when it is moved, maximized or popped out (a popped-out panel lives in another window): what a
 * panel must show again after that lives here (the dock's first invariant). The dataset page opens it on
 * every navigation (`open`), which starts a new dataset with nothing searched.
 *
 * Reads go through the app's data layer (`#lib/api/explore.api.ts`); a search that carries a file goes
 * to the client directly, on the same transport. Only the latest search may write the hits: searches
 * overlap (a filter applies on change), so each takes a sequence number and a superseded answer is
 * dropped.
 *
 * Nothing re-reads on its own when the lakehouse changes: the reader searches again, or pages, to see
 * newer rows.
 */
import { Rows } from '@workbench/arrow/rows';
import {
	activeView,
	endedBy,
	search,
	type Document,
	type Hit,
	type SearchSpec,
} from '@workbench/explorer-api';
import { activeTable } from '@workbench/explorer-api/descriptor';
import { atlasMatches, atlasRows, type MatchAsked } from '#lib/api/atlas.api.ts';
import { tableMatches } from '#lib/api/matches.api.ts';
import { reading } from '#lib/api/reading.ts';
import { dockControl } from '#lib/dock/dock-control.svelte.ts';
import type { Cut } from '#lib/dock/panel-footer.ts';
import { failureText, refusedFilter } from '#lib/failure.ts';
import { WHOLE_DOCUMENT } from '#lib/item-name.ts';
import { timed, timedRead } from '#lib/reads.svelte.ts';
import { documentsPage, rowsPage, searchHits } from '#lib/api/explore.api.ts';
import type { Asked } from '#lib/api/query.api.ts';
import type { RowFilter } from '@workbench/explorer-api/row-filters';
import { refusedWords, withoutRefused } from './filters/filters.ts';
import { columnName, itemsTable } from './filters/item-columns.ts';
import { rowKeysOf } from './utils.ts';

/** How many more hits one "show more" asks for. */
export const PAGE_STEP = 30;
/** The documents one browse page lists. */
export const PER_PAGE = 24;
/** The rows the viewer answers for one atlas selection (`POST /api/atlas/chunks`). */
export const MAP_ROWS_MAX = 1000;

export type ResultsLayout = 'list' | 'grid' | 'table';

/** What the results list in place of a search ({@link Explore.mapSelection}). */
export interface Selection {
	of: 'atlas' | 'graph' | 'query';
	/** How many rows it holds that meet the filters, and how many whatever the filters. */
	points: number;
	found: number;
	what: string;
	/** What of it was not found, where that is so. */
	cut: Cut | null;
	/** Every row of it that meets the filters, listed or not. */
	rowids: readonly number[];
	/** The query whose answer it is, which a saved view keeps. */
	asked: Asked | null;
	/** The space of the map it was made on. */
	space?: string;
}

/** A selection as whatever makes it names it, before its rows are known. */
type Selecting =
	| { of: 'atlas'; points: number; space: string }
	| { of: 'graph'; what: string }
	| { of: 'query'; what: string; asked: Asked };

/** A selection's rows by their row ids, why some may be missing, and what it is called where only the read tells. */
interface Selected {
	rowids: readonly number[];
	cut: Cut | null;
	what?: string;
}

/** Asks for what is selected, until its signal says that nobody wants it any more. */
type Select = (signal: AbortSignal) => Promise<Selected | null>;

const NO_ROWS = Rows.empty();
const NO_FILTERS: readonly RowFilter[] = [];

class Explore {
	/** The dataset being explored. */
	dataset = $state<string | null>(null);
	/** The search as last submitted. */
	spec = $state<SearchSpec>({ q: '', n: 100, mode: 'fts' });
	/** The search's hits (or the atlas selection's rows) as the answer's columns; a list builds the rows it shows. */
	hits = $state.raw<Rows>(Rows.empty());
	#active = $state.raw<Hit | null>(null);
	/** What was listed when it was opened ({@link Explore.#listing}). */
	#openedFrom = $state.raw<Rows | string | null>(null);
	/** The item open in the player. It stays open whatever is listed next (a newer search, a selection of the graph's), a
	 *  recording playing on, until another is opened or the reader closes it. Another row opened lets go of the atlas's
	 *  request to centre on the one a link opened (`centreOn`): the camera then stays where the person is working. */
	get active(): Hit | null {
		return this.#active;
	}
	/** The item open, while the rows it was opened from are the ones listed: where it stands in the list's own place (a
	 *  maximized view's rows), it gives way to what is listed next. */
	get openHere(): Hit | null {
		return this.#openedFrom === this.#listing ? this.#active : null;
	}
	set active(hit: Hit | null) {
		this.#active = hit;
		this.#openedFrom = this.#listing;
		const centring = this.centreOn;
		if (hit !== null && centring !== null && activeView().rowKey(hit) !== centring.key)
			this.centreOn = null;
	}
	loadingHits = $state(false);
	loadingMore = $state(false);
	error = $state<string | null>(null);
	/** What the last failed read threw, beside its words in `error`: a panel tells a version gone by it
	 *  (`isVersionGone`, `#lib/api/version-gone.svelte.ts`). */
	failure = $state.raw<unknown>(null);
	/** A page answered fewer hits than asked for: nothing more to page. */
	allLoaded = $state(false);
	/** How long the read that answered `hits` took; null while none has. */
	hitsMs = $state<number | null>(null);
	/** Bumped when the search is replaced from outside the search bar (a saved view, a deep link), so
	 *  the bar adopts it. */
	adopt = $state(0);

	#seq = 0;
	/** What ends the reads of the operation under way, and that of what is selected, which narrowing it again keeps. */
	#reads = new AbortController();
	#selected = new AbortController();
	/** The page was left while what it lists was being read: it is read again when the page is back. */
	#unread = false;

	layout = $state<ResultsLayout>('list');
	docsPage = $state(1);
	/** A selection shown as the results instead of a search: the atlas's, by how many points it holds, the graph's
	 *  (`what` names it: an entity, a path's two ends, an expansion's), by how many rows its entities are mentioned in, or
	 *  the items a query's answer names. The filters narrow it, as they do a search, and give back what they left out of it
	 *  once removed; a selection of the map's stands among what the search finds. The rows listed are its first
	 *  {@link MAP_ROWS_MAX}, the most the viewer answers for one selection. */
	mapSelection = $state.raw<Selection | null>(null);
	#selecting: Selecting = { of: 'atlas', points: 0, space: '' };
	#select: Select = async () => ({ rowids: [], cut: null });
	/** What was selected, found once: other filters narrow it again. */
	#found: Promise<Selected | null> = Promise.resolve(null);
	#letGo: () => void = () => {};
	/** The query of a view somebody else shared, which nothing runs but the reader's own press; null once it was run, or
	 *  let go of. */
	unasked = $state.raw<{ asked: Asked; run: () => void } | null>(null);
	/** Why each filter asked for that is not in force is not, until the reader dismisses it. */
	leftOut = $state.raw<readonly string[]>([]);
	/** The row a link opened, opened again once the search the link names has answered (`seq`, the search
	 *  it waits for): the search's own hit for it where it is among them (with its text and score), else
	 *  `fallback`, built from its key. Any later search or browse supersedes it. */
	#linked = $state.raw<{
		key: string;
		fallback: Hit;
		keys: readonly string[];
		t: number | null;
		seq: number;
	} | null>(null);

	/** The row a link opened, for the atlas to centre on once its point is in (`hitKey`'s key), each opening numbered
	 *  so the camera moves once for it. It lasts while that row is the one open and the person has not moved the atlas:
	 *  the atlas lets it go once it has centred, once the person pans or zooms it, or once its whole space is in without
	 *  the row's point (`centred`); another row opened lets it go (`active`). An Atlas panel first opened while it lasts
	 *  centres on the open row. */
	centreOn = $state.raw<{ key: string; seq: number } | null>(null);
	#centreSeq = 0;

	/** The atlas is done with the opening `seq` (centred on it, or will not): a later pan or a remount of the map is the
	 *  person's. */
	centred(seq: number): void {
		if (this.centreOn?.seq === seq) this.centreOn = null;
	}

	/** The row a link named that still waits for its search: the address keeps it until it opens. */
	get linked(): { keys: readonly string[]; t: number | null } | null {
		return this.#linked;
	}

	/** The next operation: its sequence number and what ends its reads. The one before it ends, and a linked row that
	 *  waited for that is dropped. */
	#next(): { seq: number; signal: AbortSignal } {
		const seq = ++this.#seq;
		this.#reads.abort();
		this.#reads = new AbortController();
		this.#unread = false;
		if (this.#linked !== null && this.#linked.seq !== seq) this.#linked = null;
		return { seq, signal: this.#reads.signal };
	}

	/** The page is left: what is being read for it ends. */
	leave(): void {
		this.#next();
		this.#selected.abort();
		this.#unread = this.loadingHits;
	}

	/** The page is back: what it was left reading is read again. */
	resume(): void {
		if (this.#unread) void this.refresh();
	}

	/** Nothing is searched by words or a picture, and no selection is listed: the dataset's documents or rows are browsed,
	 *  or the rows its filters find. */
	get browsing(): boolean {
		return !this.spec.q && !this.spec.image && this.mapSelection === null;
	}

	/** The search and the filters as an address and a view name what is shown: a selection made in the graph or by a query
	 *  stands in the search's place, while one made on the map is of what the search found. */
	get named(): { q: string; filters: readonly RowFilter[] } {
		const searched = this.mapSelection === null || this.mapSelection.of === 'atlas';
		return { q: searched ? this.spec.q : '', filters: this.filters };
	}

	/** What every row listed meets. */
	get filters(): readonly RowFilter[] {
		return this.spec.filters ?? NO_FILTERS;
	}

	/** Browsing rows a page at a time, and not documents: every row of a dataset whose items are its rows, or of any the
	 *  rows its filters find. */
	get pagingRows(): boolean {
		return this.browsing && (this.filters.length > 0 || activeView().itemsAreRows);
	}

	/** The rows listed: a page of those browsed, else the search's hits or the selection's rows. */
	get listed(): Rows {
		return this.pagingRows ? (this.rows()?.current?.rows ?? NO_ROWS) : this.hits;
	}

	/** What is listed, told from what is listed next: a page browsed by what it is a page of, anything else by its rows. */
	get #listing(): Rows | string {
		return this.browsing ? JSON.stringify([this.docsPage, this.filters]) : this.hits;
	}

	/** Whether what is searched ranks items by how close they are, so that none is a match and none is not. */
	get ranks(): boolean {
		const { q, image, mode } = this.spec;
		return !!image || (q.trim() !== '' && mode !== 'fts');
	}

	/** What a map of the space `space` lights of the search and the filters, as asked of the viewer; null where what is
	 *  searched has no every match, nothing is searched, or a selection made elsewhere is lit in its place. */
	matchOn(space: string): MatchAsked | null {
		const { spec, filters, mapSelection, dataset } = this;
		if (dataset === null || (mapSelection !== null && mapSelection.of !== 'atlas')) return null;
		const q = spec.q.trim();
		if (this.ranks || (q === '' && filters.length === 0)) return null;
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

	/** List what meets `filters` in place of those in force: of the search as it is, or of the selection listed, which
	 *  stays. One of the map's gives way to a search that ranks, whose results alone are lit. */
	filterBy(filters: readonly RowFilter[]): Promise<void> {
		const next = { ...this.spec, filters: filters.length > 0 ? filters : undefined };
		const { mapSelection } = this;
		if (mapSelection === null || (mapSelection.of === 'atlas' && this.ranks))
			return this.runSearch(next);
		this.spec = next;
		return this.#listSelection(mapSelection);
	}

	/** Put `filters` in force for the selection about to be listed, listing nothing. */
	narrowBy(filters: readonly RowFilter[]): void {
		this.spec = { ...this.spec, filters: filters.length > 0 ? filters : undefined };
	}

	/** Let go of the filter that a read was refused for (`failure`), and say so: whatever read asked for it, once. */
	letGoOfRefused(failure: unknown): void {
		const refused = refusedFilter(failure);
		const left = refused === null ? null : withoutRefused(this.filters, refused);
		if (refused === null || left === null) return;
		const view = activeView();
		const search = this.mapSelection === null ? activeTable() : null;
		const name = columnName(view, itemsTable(view, search), refused.column);
		this.leftOut = [...this.leftOut, refusedWords(name, failureText(failure))];
		void this.filterBy(left);
	}

	/** Another dataset starts with nothing searched, nothing open and the first browse page. */
	open(dataset: string): void {
		if (this.dataset === dataset) return;
		this.#next();
		this.#selected.abort();
		this.dataset = dataset;
		this.spec = { q: '', n: 100, mode: 'fts' };
		this.hits = Rows.empty();
		this.active = null;
		this.loadingHits = false;
		this.loadingMore = false;
		this.error = null;
		this.failure = null;
		this.allLoaded = false;
		this.hitsMs = null;
		this.docsPage = 1;
		this.mapSelection = null;
		this.unasked = null;
		this.leftOut = [];
		this.#linked = null;
		this.centreOn = null;
	}

	/**
	 * Open the row a link names by its key (`keys`, a value for each of the view's `keyFields`) and, for a
	 * recording, the moment `t` it was opened at. While the link's search is still answering, the row waits
	 * for it, so the player shows the hit the sender saw; otherwise it opens now, built from its key.
	 */
	openLinked(keys: readonly string[], t: number | null): void {
		const view = activeView();
		const extra: Hit = { _score: 0, alignments: [] };
		view.keyFields.forEach((field, i) => (extra[field] = keys[i]));
		const doc = String(extra[view.docKeyField] ?? '');
		const fallback = this.playerRow(doc, t ?? 0, t ?? 0, extra);
		this.centreOn = { key: view.rowKey(fallback), seq: ++this.#centreSeq };
		if (this.loadingHits) {
			this.#linked = { key: view.rowKey(fallback), fallback, keys, t, seq: this.#seq };
		} else {
			this.active = fallback;
		}
	}

	/** Open the row a link named, once the search it waited for has answered `hits`; what is open stays where none waits. */
	#openWaiting(): void {
		const linked = this.#linked;
		if (linked === null) return;
		const at = rowKeysOf(this.hits).indexOf(linked.key);
		this.active = at >= 0 ? this.hits.row(at) : linked.fallback;
		this.#linked = null;
	}

	/** The browse page's documents, read for the current dataset. */
	documents() {
		return this.dataset === null
			? null
			: documentsPage({ dataset: this.dataset, page: this.docsPage, perPage: PER_PAGE });
	}

	/** The browse page's rows that meet the filters, read for the current dataset: what a dataset whose items are its rows
	 *  (it declares no document, a corpus of texts) is browsed by, in place of its documents. */
	rows() {
		if (this.dataset === null) return null;
		const { dataset, docsPage: page, filters } = this;
		return rowsPage({ dataset, page, perPage: PER_PAGE, filters: $state.snapshot(filters) });
	}

	/** Open `hit`, chosen in whatever lists or draws it: the inspector shows it, opened where it is closed. */
	openItem(hit: Hit): void {
		this.active = hit;
		dockControl.inspect();
	}

	/** Open a browsed document from its start. */
	openDocument(doc: Document): void {
		const view = activeView();
		this.openItem(
			this.playerRow(view.docId(doc), 0, view.duration(doc) ?? 0, {
				...doc,
				[WHOLE_DOCUMENT]: true,
			}),
		);
	}

	/** A row the player can open: the doc key, the other key fields zeroed, and a time span. */
	playerRow(docId: string, start: number, end: number, extra?: Hit): Hit {
		const view = activeView();
		const row: Hit = { ...extra, _score: 0, alignments: [] };
		for (const key of view.keyFields) if (!(key in row)) row[key] = 0;
		row[view.docKeyField] = docId;
		const time = view.descriptor.declared.time;
		if (time) {
			row[time.start] = start;
			row[time.end] = end;
		}
		return row;
	}

	/** Apply a search the bar did not submit (a saved view, a deep link): the bar adopts it. */
	apply(next: SearchSpec): void {
		void this.runSearch(next);
		this.adopt += 1;
	}

	async runSearch(next: SearchSpec): Promise<void> {
		const { seq, signal } = this.#next();
		this.#selected.abort();
		this.mapSelection = null;
		if (JSON.stringify(next.filters ?? []) !== JSON.stringify(this.filters)) this.docsPage = 1;
		this.spec = { ...next, n: next.n ?? PAGE_STEP };
		this.allLoaded = false;
		if (!this.spec.q && !this.spec.image) {
			this.hits = Rows.empty();
			this.hitsMs = null;
			this.loadingHits = false;
			this.error = null;
			this.failure = null;
			return;
		}
		this.loadingHits = true;
		this.error = null;
		this.failure = null;
		try {
			const requested = this.spec.n ?? PAGE_STEP;
			const { value: result, ms } = await this.#search(this.spec, signal);
			if (seq !== this.#seq) return;
			this.hits = result;
			this.hitsMs = ms;
			this.#openWaiting();
			if (result.length < requested) this.allLoaded = true;
		} catch (e) {
			if (seq !== this.#seq) return;
			this.#failed(e);
		} finally {
			if (seq === this.#seq) this.loadingHits = false;
		}
	}

	/** The rows asked for could not be read. */
	#failed(e: unknown): void {
		this.hits = Rows.empty();
		this.#openWaiting();
		this.error = failureText(e);
		this.failure = e;
		this.letGoOfRefused(e);
	}

	/** Ask for {@link PAGE_STEP} more hits, by searching again with a larger `n`. */
	async loadMore(): Promise<void> {
		if (this.loadingMore || this.allLoaded) return;
		this.loadingMore = true;
		const { seq, signal } = this.#next();
		try {
			const nextN = (this.spec.n ?? PAGE_STEP) + PAGE_STEP;
			const { value: result, ms } = await this.#search({ ...this.spec, n: nextN }, signal);
			if (seq === this.#seq) {
				this.hits = result;
				this.hitsMs = ms;
				this.spec = { ...this.spec, n: nextN };
				if (result.length < nextN) this.allLoaded = true;
			}
		} catch (e) {
			// The hits already shown stay; the header says the page could not be read.
			if (seq === this.#seq) {
				this.error = `More results could not be read: ${failureText(e)}`;
				this.failure = e;
			}
		} finally {
			this.loadingMore = false;
		}
	}

	/** Show a selection of the map of `space` as the results, by its points' stable row ids: `shown`, those selected now,
	 *  and `whole`, all that was picked, which the filters narrow. */
	showMapSelection(space: string, shown: number[], whole: number[]): Promise<void> {
		const rowids = this.ranks ? shown : whole;
		return this.showSelection({ of: 'atlas', points: shown.length, space }, async () => ({
			rowids,
			cut: null,
		}));
	}

	/** Show a selection's rows as the results: `select` answers their row ids, asked again when the reader tries again; or
	 *  null where there is no such thing to select, and what was shown before is shown again. `letGo` lets go of what was
	 *  selected, once the reader clears it. */
	async showSelection(
		selection: Selecting,
		select: Select,
		letGo: () => void = () => {},
	): Promise<void> {
		this.#selecting = selection;
		this.#select = select;
		this.#letGo = letGo;
		this.unasked = null;
		this.#selected.abort();
		this.#selected = new AbortController();
		this.#found = select(this.#selected.signal);
		const none = { points: 0, found: 0, what: '', cut: null, rowids: [], asked: null };
		await this.#listSelection({ ...none, ...selection });
	}

	/** List the rows of what was selected, `named` until it is found, that meet the filters. */
	async #listSelection(named: Selection): Promise<void> {
		const { seq, signal } = this.#next();
		this.mapSelection = named;
		// The search's hits are not the selection's: nothing is listed, and nothing can be sent, until its rows answer.
		this.hits = Rows.empty();
		this.hitsMs = null;
		this.loadingHits = true;
		this.error = null;
		this.failure = null;
		try {
			const {
				value: { found, rowids, rows },
				ms,
			} = await timed(async () => {
				const found = await this.#found;
				const all = found?.rowids ?? [];
				const rowids = await this.#meeting(all, named.space, signal);
				const rows =
					rowids.length === 0
						? Rows.empty()
						: await atlasRows(rowids.slice(0, MAP_ROWS_MAX), signal);
				return { found, rowids, rows };
			});
			if (seq !== this.#seq) return;
			if (found === null) return this.dismissMapSelection();
			const { cut, what = named.what } = found;
			const counts = { points: rowids.length, found: found.rowids.length };
			this.mapSelection = { ...named, ...counts, what, cut, rowids };
			this.hits = rows;
			this.hitsMs = ms;
			this.#openWaiting();
			this.allLoaded = true;
		} catch (e) {
			if (seq !== this.#seq) return;
			this.#failed(e);
		} finally {
			if (seq === this.#seq) this.loadingHits = false;
		}
	}

	/** Those of `rowids` that meet the filters, in their order: rows of the default search's table, whose row ids a graph's
	 *  and a query's doors answer whichever search the page is on, or of the map's table where they were
	 *  selected on the map of `space`, among what the search finds. */
	async #meeting(
		rowids: readonly number[],
		space: string | undefined,
		signal: AbortSignal,
	): Promise<readonly number[]> {
		const { dataset, filters } = this;
		if (space !== undefined) {
			const lit = this.matchOn(space);
			if (lit === null || rowids.length === 0) return rowids;
			return rowids.filter((await atlasMatches(lit).until(signal)).tester());
		}
		const table = itemsTable(activeView(), null);
		if (dataset === null || table === null || filters.length === 0 || rowids.length === 0)
			return rowids;
		const version = reading.versionOf(dataset, table);
		const asked = { dataset, table, version, q: null, filters: $state.snapshot(filters) };
		return rowids.filter((await tableMatches(asked).until(signal)).tester());
	}

	/** The reader cleared the selection listed: it is let go of where it was made too. */
	clearMapSelection(): void {
		this.dismissMapSelection();
		this.#letGo();
	}

	/** List the search a selection replaced again; what was selected stays so where it was. */
	dismissMapSelection(): void {
		void this.runSearch(this.spec);
	}

	/** Read again what is shown, the panel's Try again, at the versions the page reads (`#lib/api/reading.ts`). It
	 *  never rejects: a failure is the panel's to say, from the search's `error` or the browse read's own. */
	async refresh(): Promise<void> {
		if (this.mapSelection !== null) {
			await this.showSelection(this.#selecting, this.#select, this.#letGo);
			return;
		}
		if (this.browsing) {
			await (this.pagingRows ? this.rows() : this.documents())?.refresh().catch(() => {});
			return;
		}
		await this.runSearch(this.spec);
	}

	/** A search through the data layer, or straight to the client when it carries an image, with how long it took. */
	#search(spec: SearchSpec, signal: AbortSignal): Promise<{ value: Rows; ms: number | null }> {
		if (spec.image) return timed(() => search(spec, endedBy(signal)));
		const { image: _image, ...keyed } = spec;
		return timedRead(searchHits({ dataset: this.dataset ?? '', spec: keyed }), signal);
	}
}

export const explore = new Explore();
