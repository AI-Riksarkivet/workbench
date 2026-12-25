/**
 * Which panes the right-hand viewer may show for the active corpus.
 *
 * The defect this exists to prevent: viewing a still IMAGE offered a time scrubber, a Transcript tab
 * and a Speakers tab. The media ELEMENT was already chosen from the corpus's declared kind — an image
 * corpus correctly got an `<img>` and not a `<video>` — but the chrome AROUND it was wrapped in
 * `{#if !isFullscreen}` and nothing else, so every corpus got the full audio/video apparatus whether
 * or not one word of it applied.
 *
 * Gate on what the dataset DECLARES, using the capability names the SERVICE already reads, so a declaration cannot mean one thing to the UI and another to the endpoint
 * behind it.
 *
 *   timeline    <- the corpus is time-based at all
 *   Transcript  <- `alignments`   (what `transcripts.py` looks up for the alignment table)
 *   Speakers    <- `diarization`  (what `diarization.py` looks up for speaker turns)
 *
 * Pure, so "what does an image corpus offer" is answerable without a browser.
 */

/** The subset of `DatasetView` this reads, declared structurally so the module imports no client. */
export interface ViewerCapabilities {
	isPlayable: boolean;
	hasCapability(name: string): boolean;
}

export interface Panes {
	/** The chunk scrubber under the media. Meaningless without a time axis. */
	timeline: boolean;
	transcript: boolean;
	speakers: boolean;
	/** Whether the tab strip is worth drawing at all — one tab is a label, not a choice. */
	tabs: boolean;
}

export function panesFor(view: ViewerCapabilities | null): Panes {
	// Null view = the descriptor has not landed. Nothing conditional, matching the sidebar's
	// fail-closed posture: showing a Transcript tab that may vanish is worse than showing it late.
	if (view === null) return { timeline: false, transcript: false, speakers: false, tabs: false };

	const transcript = view.hasCapability('alignments');
	const speakers = view.hasCapability('diarization');
	return {
		timeline: view.isPlayable,
		transcript,
		speakers,
		// Both gone means no strip. Note this is NOT `transcript || speakers` collapsed away: a corpus
		// with exactly one of them still gets the strip, because the strip is also where the
		// fullscreen toggle lives.
		tabs: transcript || speakers,
	};
}

/**
 * The tab actually shown, given what the user picked and what the corpus offers.
 *
 * Derived rather than corrected: clamping by ASSIGNING `tab` inside an effect is the anti-pattern
 * that makes this kind of coupling invisible, and it would also fight the user — switching corpora
 * would silently rewrite a choice they could not see being rewritten.
 */
export function shownTab(
	picked: 'transcript' | 'speakers',
	panes: Panes,
): 'transcript' | 'speakers' | null {
	if (picked === 'speakers' && panes.speakers) return 'speakers';
	if (picked === 'transcript' && panes.transcript) return 'transcript';
	// The pick is unavailable here — fall back to whichever the corpus does declare.
	if (panes.transcript) return 'transcript';
	if (panes.speakers) return 'speakers';
	return null;
}

/**
 * What a dataset with no workbench descriptor offers, read from one table's columns (the viewer's
 * `ColumnView`: its kind and the indices the table itself carries). Nothing is guessed: text search
 * needs a full-text index, similar rows a vector index (and either a table with no column of its own under the name Lance
 * gives what it ranks by), and annotation a dataset of a source that may be
 * annotated (a lakehouse, or one git marks annotatable) with a descriptor naming its rows' identity. Each capability the table lacks carries the reason a disabled
 * control shows. (Its Atlas, Graph and Tree are the person's to set up: `plainGates`.)
 */
export interface PlainColumn {
	name: string;
	kind: string;
	text_search: boolean;
	similar: boolean;
}

export interface PlainPanes {
	/** The column a text search runs over, or why there is none. */
	search: { column: string } | { why: string };
	/** The vector column similar rows are ranked by, or why there is none. */
	similar: { column: string } | { why: string };
	/** Why the rows cannot be sent to a project. */
	send: string;
}

/** Why a plain table's rows cannot be sent where its source could be: nothing names an item of it yet. */
export const UNDESCRIBED = 'Describe this dataset first: its rows have no identity yet.';

export function plainPanes(columns: readonly PlainColumn[], readOnly: string | null): PlainPanes {
	const searchable = columns.find((c) => c.text_search);
	const similar = columns.find((c) => c.similar);
	/** Why nothing ranks the rows by `kind`: what the table lacks, or its own column under Lance's `name`. */
	const unranked = (kind: string, index: string, name: string): string => {
		if (!columns.some((c) => c.kind === kind)) return `this table has no ${kind} column`;
		return columns.some((c) => c.name === name)
			? `this table has a column of its own called ${name}, the name Lance gives what it ranks rows by`
			: `no ${kind} column of this table carries a ${index} index`;
	};
	return {
		search: searchable
			? { column: searchable.name }
			: { why: unranked('text', 'full-text', '_score') },
		similar: similar
			? { column: similar.name }
			: { why: unranked('vector', 'vector', '_distance') },
		send: readOnly ?? UNDESCRIBED,
	};
}

/** The part of `DatasetView` that says what media its items have. */
export interface MediaCapabilities {
	mediaKind: 'image' | 'audio' | 'video' | 'none';
	hasCapability(name: string): boolean;
}

/** Whether a described dataset's items have media to show, from what it declares: a document's media, or a frame per
 *  item (`frames`). A dataset with neither (a corpus of texts) has nothing for a player, and its inspector opens on its
 *  row. */
export function itemsHaveMedia(view: MediaCapabilities): boolean {
	return view.mediaKind !== 'none' || view.hasCapability('frames');
}

/**
 * The dock panels a dataset can feed, and why each other one cannot: the one place a panel's gate is
 * decided, read by the dock's "open a panel" menu (an unavailable panel is listed disabled with this
 * reason, never hidden), by a panel already open on a dataset that cannot feed it (it shows the same
 * reason inside), and by the default layout (which opens only the panels the dataset can feed).
 *
 * The reasons are phrased about the dataset ("declares no knowledge graph") rather than the product: an
 * absent entry reads as a feature the workbench lacks, a disabled one says what to declare. The gates read
 * what the viewer itself reads: the graph the description states and the tables it is read from, `topics` the capability
 * its topics door looks up, and the atlas gates on the declared spaces its atlas door draws.
 */
export type DockPanel =
	| 'results'
	| 'player'
	| 'row'
	| 'neighbours'
	| 'atlas'
	| 'graph'
	| 'tree'
	| 'query'
	| 'schema'
	| 'reads';

/** A panel's gate: null when the dataset can feed it, else why not. */
export type PanelGates = Readonly<Record<DockPanel, string | null>>;

/** The subset of `DatasetView` the panel gates read, declared structurally so the module imports no client. */
export interface PanelCapabilities {
	hasCapability(name: string): boolean;
	atlasSpaces: readonly { table: string }[];
	/** The graph its description states, null for none, and the tables of it the reader has not opened, each with why
	 *  where the catalog refused it, null where the dataset holds none of that name. */
	graph: object | null;
	absentGraphTables: readonly { table: string; reason: string | null }[];
	comparesItems: boolean;
}

/** One column of a plain table as its schema names it (the viewer's `ColumnInfo`). */
export interface SchemaColumn {
	name: string;
	arrow_type: string;
	vector_dim?: number | null | undefined;
	is_blob?: boolean | undefined;
}

/** The width of a fixed-size list of numbers as pyarrow names its type (`fixed_size_list<item: float>[16]`). */
function vectorDim(arrowType: string): number {
	const found = /^fixed_size_list<[^>]*\b(u?int\d+|halffloat|float|double)>\[(\d+)\]$/.exec(
		arrowType,
	);
	return found ? Number(found[2]) : 0;
}

/** A column's kind from its Arrow type, as the viewer's `column_kind` reads it, for the kinds a set-up reads;
 *  any other is `other`. */
export function schemaKind(column: SchemaColumn): string {
	const t = column.arrow_type.toLowerCase();
	if (column.is_blob) return 'blob';
	if ((column.vector_dim ?? 0) > 0 || vectorDim(t) > 0) return 'vector';
	if (/^(large_)?string$|^utf8$|^string_view$/.test(t)) return 'text';
	if (t === 'bool') return 'boolean';
	if (/^u?int(8|16|32|64)$/.test(t)) return 'integer';
	if (/^(halffloat|float|double)$/.test(t)) return 'float';
	const named = /^(decimal|timestamp|date|time|duration)/.exec(t)?.[1];
	return named ?? 'other';
}

/** What the viewer's set-up reads can name, as its dataset facts answer it (`setup_limits`). */
export interface SetupLimits {
	vector_max_dim: number;
}

/** The limits a caller with no dataset facts gates by: the viewer's own (`VECTOR_MAX_DIM`). */
const DEFAULT_SETUP_LIMITS: SetupLimits = { vector_max_dim: 2048 };

/**
 * Which of a plain table's views its columns could feed, once a person sets them up, and why not: the Atlas
 * places a point by two numeric columns or one vector column, the Graph links two columns of ids or names,
 * and the Tree nests by a text path or an id and a parent. A view its columns could feed is offered as
 * "Set up…"; one they could not is disabled with this reason.
 */
export function plainGates(
	columns: readonly SchemaColumn[],
	limits: SetupLimits = DEFAULT_SETUP_LIMITS,
): Pick<PanelGates, 'atlas' | 'graph' | 'tree'> {
	const kinds = columns.map((c) => ({
		kind: schemaKind(c),
		dim: c.vector_dim ?? vectorDim(c.arrow_type.toLowerCase()),
	}));
	const numbers = kinds.filter((k) => ['integer', 'float', 'decimal'].includes(k.kind)).length;
	// A vector wider than the viewer projects is refused there, so it is not offered here.
	const vectors = kinds.filter(
		(k) => k.kind === 'vector' && k.dim >= 2 && k.dim <= limits.vector_max_dim,
	).length;
	const keys = kinds.filter((k) => k.kind === 'text' || k.kind === 'integer').length;
	const texts = kinds.filter((k) => k.kind === 'text').length;
	return {
		atlas:
			vectors > 0 || numbers >= 2
				? null
				: numbers === 1
					? 'a point is placed by two numeric columns or one vector column, and this table has one numeric column'
					: 'a point is placed by two numeric columns or one vector column, and this table has neither',
		graph:
			keys >= 2
				? null
				: 'a graph links two columns of ids or names, and this table has fewer than two',
		tree:
			texts >= 1 || keys >= 2
				? null
				: 'a tree nests rows by a text path or by an id and a parent, and this table has neither',
	};
}

/** Why a dataset has no graph to draw or to ask, `view` null for one with no description; null where it has one. */
export function graphGate(
	view: Pick<PanelCapabilities, 'graph' | 'absentGraphTables'> | null,
): string | null {
	if (view === null) return 'this dataset has no description, so it declares no knowledge graph';
	if (view.graph === null) return 'this dataset declares no knowledge graph';
	const absent = view.absentGraphTables;
	const lacking = absent.filter(({ reason }) => reason === null).map(({ table }) => table);
	const from = [
		...(lacking.length > 0 ? [`${lacking.join(', ')}, which this dataset does not hold`] : []),
		...absent.flatMap(({ table, reason }) => (reason === null ? [] : [`${table}: ${reason}`])),
	];
	return from.length === 0 ? null : `its knowledge graph is read from ${from.join('; and from ')}`;
}

/**
 * `view` is the stamped dataset's view, or null while its descriptor is read; `plain` is a dataset shown
 * as a plain table (no descriptor), whose views are the person's to set up from `columns`, the table in
 * view's (`plainGates`). `rowTable` is the table in view: an atlas space is bound to one table, so a space
 * over `pages` has nothing to draw while the reader searches `lines`; with no table chosen, any declared
 * space feeds it.
 */
export function panelGates(
	view: PanelCapabilities | null,
	{
		rowTable = null,
		plain = false,
		columns = [],
		limits = DEFAULT_SETUP_LIMITS,
		tables = null,
	}: {
		rowTable?: string | null;
		plain?: boolean;
		columns?: readonly SchemaColumn[];
		limits?: SetupLimits;
		/** How many of the dataset's tables could be opened; null while that is not known. */
		tables?: number | null;
	} = {},
): PanelGates {
	const query = tables === 0 ? 'none of this dataset’s tables could be opened' : null;
	if (plain) {
		const player =
			'nothing describes this table’s media to a player, and Row shows a row’s own pictures and sound';
		const neighbours =
			'nothing names an item of this table, and Row’s Similar rows lists the rows nearest one';
		return {
			results: null,
			player,
			row: null,
			neighbours,
			query,
			schema: null,
			reads: null,
			...plainGates(columns, limits),
		};
	}
	if (view === null) {
		const reading = 'the dataset is still being read';
		return {
			results: null,
			player: null,
			row: null,
			neighbours: reading,
			atlas: reading,
			graph: reading,
			tree: reading,
			query: reading,
			schema: null,
			reads: null,
		};
	}
	const atlas =
		rowTable === null
			? view.atlasSpaces.length > 0
			: view.atlasSpaces.some((space) => space.table === rowTable);
	return {
		results: null,
		player: null,
		row: null,
		neighbours: view.comparesItems
			? null
			: 'this dataset declares no vectors to compare its items by',
		atlas: atlas
			? null
			: `this dataset’s description names no x and y columns for an atlas${view.atlasSpaces.length === 0 ? '' : ' of the table in view'}`,
		graph: graphGate(view),
		// The schema, not whether the hierarchy has been computed: a declared tree that is not built yet
		// opens, and its panel says none has been written.
		tree: view.hasCapability('topics') ? null : 'this dataset declares no topic hierarchy',
		query,
		// Read from the tables' own metadata, which every dataset has.
		schema: null,
		// The page's own reads, whatever it reads.
		reads: null,
	};
}

/**
 * Why a dataset's rows cannot be sent to a project, or null when they can: the one gate every "Send to a
 * project" control reads, for a stamped dataset (why its source may not be annotated, `facts.read_only`) and a
 * plain one (which also lacks a descriptor naming its rows' identity, `plainPanes`).
 */
export function sendGate(
	facts: { stamped: boolean; read_only: string | null } | null,
): string | null {
	if (facts === null) return null;
	return facts.stamped ? facts.read_only : plainPanes([], facts.read_only).send;
}

/** Why a dataset whose rows may be sent has nothing to send yet: what the reader does first, as the place it is sent
 *  from says it. */
export function nothingListed(searchable: boolean): string {
	return searchable
		? 'Search, or select a region of the atlas, then send what is listed to a project.'
		: 'Select a region of the atlas, then send what is listed to a project.';
}
