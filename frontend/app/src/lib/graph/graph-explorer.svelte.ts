/**
 * The dataset's knowledge graph as the Graph panel explores it: the subgraph laid out (the overview, or one
 * entity's neighbourhood), the entity selected with its passages and neighbours, the trail of entities visited,
 * the entity search and the Cypher console.
 *
 * A module and not the panel's state, because the dock remounts a panel it moves, maximizes or pops out
 * (`#lib/dock/Dock.svelte`'s panel rule): a maximized graph shows the entity it showed docked. `open` starts
 * another dataset afresh.
 *
 * The graph drawn and the steps made on it (a node expanded in place, a focus, paths, undo) are `./graph-steps.svelte.ts`.
 *
 * THE SELECTION IS SHARED, by one rule: the rows of an entity, or of several (those along a path, an expansion's or a
 * focus's), are the rows of the passages the graph says mention them (`/api/graph/rows`, through `explore`), so what
 * the Results panel lists, the Atlas lights up and a project is sent are the passages the entity's own panel counts. A
 * search for an entity's name is another question, whose answer differs where a text spells the name otherwise.
 * A passage opens in the Player panel. Reads go through `#lib/api/graph.api.ts`, as the person; only the latest
 * load writes the state, so an answer for an entity the reader has left is dropped.
 */
import { tick } from 'svelte';
import {
	type GraphCypherResponse,
	type GraphEdges,
	type GraphEntityResponse,
	type GraphMatch,
	type GraphNodes,
} from '@workbench/explorer-api';
import { activeView } from '@workbench/explorer-api/descriptor';
import {
	graphEntity,
	graphMatches,
	graphNeighbours,
	graphPaths,
	graphRows,
	graphSubgraph,
	runCypher,
} from '#lib/api/graph.api.ts';
import { reading } from '#lib/api/reading.ts';
import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
import { timed, timedRead } from '#lib/reads.svelte.ts';
import { dockControl } from '#lib/dock/dock-control.svelte.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import { GraphSteps, NO_GRAPH } from './graph-steps.svelte.ts';
import { labelTypes } from './graph-questions.ts';
import { typesMet } from './type-icons.ts';

export type GraphView = 'graph' | 'table' | 'json';

class GraphExplorer {
	/** The dataset this state is for. */
	dataset = $state<string | null>(null);
	view = $state<GraphView>('graph');
	loading = $state(false);
	/** Why the last subgraph or entity could not be read. */
	failure = $state.raw<{ what: string; error: unknown } | null>(null);
	/** Why the node a link or a saved view names is not the one shown, until the reader dismisses it or picks another. */
	unnamed = $state<string | null>(null);

	searchQ = $state('');
	matches = $state.raw<GraphMatch[]>([]);
	dropdownOpen = $state(false);

	cypherText = $state('');
	cypherOpen = $state(false);
	cypherResult = $state.raw<GraphCypherResponse | null>(null);
	cypherRunning = $state(false);
	/** How long the read of the graph shown took, and the console's last query; null while none has. */
	readMs = $state<number | null>(null);
	cypherMs = $state<number | null>(null);

	detail = $state.raw<GraphEntityResponse | null>(null);
	/** Whether the selected entity's panel is open; closing it keeps the selection. */
	detailOpen = $state(false);
	selectedId = $state<string | null>(null);
	/** The trail the breadcrumb shows; empty is the overview. */
	trail = $state.raw<{ id: string; name: string }[]>([]);

	/** The graph drawn, and the reader's steps on it: a node expanded, the graph narrowed to one, paths found, undo. */
	readonly steps = new GraphSteps({
		neighbours: (id, shown, limit) => graphNeighbours(this.dataset ?? '', id, shown, limit),
		paths: async (from, to) => {
			const dataset = this.dataset ?? '';
			return await graphPaths({ dataset, at: reading.at(dataset), from, to });
		},
	});
	/** The type the legend shows alone; null shows every one. */
	isolated = $state<string | null>(null);

	#loadSeq = 0;
	#cypherSeq = 0;
	#searchTimer: ReturnType<typeof setTimeout> | undefined;
	/** The load the reader last asked for, which "Try again" repeats. */
	#lastLoad: () => Promise<void> = () => this.loadOverview();
	/** The dataset whose first layout was asked for: it is asked once, and a failure waits for Try again. */
	#attempted: string | null = null;

	/**
	 * Start `dataset` afresh, with `entity` selected when a link or a saved view names one. For the dataset already open,
	 * one naming another entity selects it. Answers whether `entity` was not the one selected already: its rows are the
	 * caller's to list (`listEntity`), unless what names it lists a search.
	 */
	open(dataset: string, entity: string | null = null): boolean {
		if (this.dataset === dataset) {
			if (entity === null || entity === this.selectedId) return false;
			this.unnamed = null;
			this.selectedId = entity;
			if (this.#attempted === dataset) void this.selectEntity(entity, { list: false });
			return true;
		}
		this.#attempted = null;
		this.#loadSeq++;
		this.#cypherSeq++;
		clearTimeout(this.#searchTimer);
		this.dataset = dataset;
		this.view = 'graph';
		this.loading = false;
		this.failure = null;
		this.unnamed = null;
		this.searchQ = '';
		this.matches = [];
		this.dropdownOpen = false;
		this.cypherText = '';
		this.cypherOpen = false;
		this.cypherResult = null;
		this.cypherRunning = false;
		this.readMs = null;
		this.cypherMs = null;
		this.detail = null;
		this.detailOpen = false;
		this.selectedId = entity;
		this.trail = [];
		// The types the description states by their labels first, so each has one colour whichever node a link opens on.
		this.steps.open(NO_GRAPH, typesMet([], labelTypes(activeView().graph)));
		this.isolated = null;
		return entity !== null;
	}

	/**
	 * Lay the dataset out once its graph is built: the selected entity's neighbourhood, else the overview.
	 * Asked once per dataset and the versions it is read at: a panel remounted draws what is held, a page read again at
	 * newer versions asks again (`readAgain`), and a read that failed is asked again only when the person presses Try
	 * again (`retry`).
	 */
	ensureLoaded(): void {
		const dataset = this.dataset;
		if (dataset === null || this.#attempted === dataset) return;
		this.#attempted = dataset;
		if (this.selectedId !== null) void this.selectEntity(this.selectedId, { list: false });
		else void this.loadOverview();
	}

	/** The page reads `dataset` at newer versions (the status bar's Refresh): what is shown is asked again at them when
	 *  the panel next lays it out (`ensureLoaded`), the entity selected kept. */
	readAgain(dataset: string): void {
		if (this.dataset !== dataset || this.#attempted !== dataset) return;
		this.#attempted = null;
		this.steps.open(NO_GRAPH, this.steps.types);
	}

	/** The person's Try again: the read that failed is asked once more. */
	retry(): Promise<void> {
		return this.#lastLoad();
	}

	/** The reader asked for the overview: the graph's selection goes with the graph it was made on. */
	showOverview(): void {
		if (explore.mapSelection?.of === 'graph') explore.dismissMapSelection();
		void this.loadOverview();
	}

	async loadOverview(): Promise<void> {
		const dataset = this.dataset;
		if (dataset === null) return;
		const mine = ++this.#loadSeq;
		this.#lastLoad = () => this.loadOverview();
		this.loading = true;
		this.failure = null;
		try {
			const { value: sub, ms } = await timedRead(
				graphSubgraph({ dataset, at: reading.at(dataset), entityId: null, limit: 120 }),
			);
			if (mine !== this.#loadSeq) return;
			this.readMs = ms;
			this.selectedId = null;
			this.detail = null;
			this.detailOpen = false;
			this.trail = [];
			await this.#place(mine, sub);
		} catch (err) {
			if (mine === this.#loadSeq)
				this.failure = { what: 'The graph could not be loaded.', error: err };
		} finally {
			if (mine === this.#loadSeq) this.loading = false;
		}
	}

	/**
	 * Select an entity: its panel opens and (unless `list` is off, as when a link restores it, whose rows it has listed)
	 * the results list the rows that mention it. One drawn already is selected where it is; another's neighbourhood is laid
	 * out in the graph's place, as it is for one drawn when asked for (`around`).
	 */
	async selectEntity(
		id: string,
		{ list = true, around = false }: { list?: boolean; around?: boolean } = {},
	): Promise<void> {
		const dataset = this.dataset;
		if (dataset === null) return;
		const mine = ++this.#loadSeq;
		this.#lastLoad = () => this.selectEntity(id, { list, around });
		const inPlace = !around && this.steps.has(id);
		this.dropdownOpen = false;
		this.view = 'graph';
		this.loading = true;
		this.failure = null;
		try {
			// The two reads run at once: what is shown took as long as the slower.
			const at = reading.at(dataset);
			const [sub, { value: d, ms: entityMs }] = await Promise.all([
				inPlace ? null : timedRead(graphSubgraph({ dataset, at, entityId: id, limit: 60 })),
				timedRead(graphEntity({ dataset, at, entityId: id })),
			]);
			if (mine !== this.#loadSeq) return;
			// What the footer times is the graph drawn, which an entity selected where it is does not read again.
			if (sub !== null)
				this.readMs = sub.ms === null || entityMs === null ? null : Math.max(sub.ms, entityMs);
			// A link may name no node of this graph, or one by a key two node types hold: the overview stands, and why is said.
			if (d.entity === null) {
				this.#nameless(id, d.why);
				await this.loadOverview();
				return;
			}
			// The node by its own id, which a link that gave its key alone does not.
			const { entity_id: node, name } = d.entity;
			this.unnamed = null;
			this.selectedId = node;
			this.detail = d;
			this.detailOpen = true;
			// Revisiting a crumb truncates the trail back to it; a new hop appends.
			const back = this.trail.findIndex((c) => c.id === node);
			this.trail = back >= 0 ? this.trail.slice(0, back + 1) : [...this.trail, { id: node, name }];
			if (sub !== null) await this.#place(mine, sub.value);
			if (mine !== this.#loadSeq) return;
			if (list) this.listRows([node], name);
		} catch (err) {
			if (mine === this.#loadSeq)
				this.failure = { what: 'This entity could not be loaded.', error: err };
		} finally {
			if (mine === this.#loadSeq) this.loading = false;
		}
	}

	/** A node picked in the graph or found by the search: where a path is waiting for its other end it is that, else it is
	 *  selected. */
	pick(id: string): void {
		if (this.steps.pathFrom === null) void this.selectEntity(id);
		else void this.pathTo(id);
	}

	/** Find the paths to `id`, and list the rows along the first. */
	async pathTo(id: string): Promise<void> {
		this.dropdownOpen = false;
		this.searchQ = '';
		this.matches = [];
		this.view = 'graph';
		if (await this.steps.pathTo(id)) this.followPath(0);
	}

	/** Follow one of the paths found: it is lit, and the rows its entities are mentioned in are the panels' selection. */
	followPath(index: number): void {
		const { steps } = this;
		steps.follow(index);
		const route = steps.route;
		if (route === null) return;
		this.listRows(route, `${steps.nameOf(route[0]!)} to ${steps.nameOf(route.at(-1)!)}`);
	}

	/** List the rows `ids` are mentioned in as the results, which the Atlas lights and a project can be sent. */
	listRows(ids: readonly string[], what: string): void {
		const dataset = this.dataset;
		if (dataset === null) return;
		void explore.showSelection({ of: 'graph', what }, () => graphRows(dataset, ids));
		// A maximized graph lists the rows itself, as the page it stands in for did.
		if (dockControl.maximized !== 'graph') dockControl.reveal('results');
	}

	/** List the rows entity `id` is mentioned in, for a link or a saved view that names it by its id alone: its name is
	 *  read beside them. Whatever panel is in front stays there. */
	listEntity(id: string): void {
		const { dataset } = this;
		if (dataset === null) return;
		void explore.showSelection({ of: 'graph', what: 'an entity' }, async () => {
			const [rows, { entity, why }] = await Promise.all([
				graphRows(dataset, [id]),
				graphEntity({ dataset, at: reading.at(dataset), entityId: id }),
			]);
			if (entity !== null) return { ...rows, what: entity.name };
			if (this.dataset === dataset) this.#nameless(id, why);
			return null;
		});
	}

	/** `id`, which a link or a view named, is no one node of the graph: nothing is selected by it, and why is said. */
	#nameless(id: string, why: string | null | undefined): void {
		this.unnamed = why ?? `the graph holds no node “${id}”`;
		if (this.selectedId === id) this.selectedId = null;
	}

	/** Open a passage in the inspector, at the moment it mentions the entity, titled and worded as the passage is. */
	openPassage(passage: {
		doc_id: string;
		start: number | null;
		end: number | null;
		title: string;
		text: string;
	}): void {
		const view = activeView();
		// The row the results already hold for this passage (the entity's rows are listed) is opened as it
		// is: a page corpus's passage names its document, not which of its pages, and the hit names both.
		// Read from the hits' columns: the document key and the body.
		const hits = explore.hits;
		const docs = hits.texts(view.docKeyField);
		const bodies = view.bodyField ? hits.texts(view.bodyField) : [];
		const at = docs.findIndex(
			(doc, i) => doc === passage.doc_id && (bodies[i] ?? '') === passage.text,
		);
		if (at >= 0) {
			explore.active = hits.row(at);
			dockControl.inspect();
			return;
		}
		const shown: Record<string, unknown> = {};
		const titleField = view.titleFields[0];
		if (titleField) shown[titleField] = passage.title;
		if (view.bodyField) shown[view.bodyField] = passage.text;
		explore.active = explore.playerRow(passage.doc_id, passage.start ?? 0, passage.end ?? 0, {
			...shown,
			_score: 0,
			alignments: [],
		});
		dockControl.inspect();
	}

	async runQuery(): Promise<void> {
		const dataset = this.dataset;
		const q = this.cypherText.trim();
		if (!q || dataset === null) return;
		this.cypherOpen = true;
		this.view = 'table';
		this.cypherRunning = true;
		const mine = ++this.#cypherSeq;
		const { value: res, ms } = await timed(() => runCypher(dataset, q));
		if (mine !== this.#cypherSeq) return;
		this.cypherRunning = false;
		this.cypherMs = ms;
		// A refused or unreachable console call shows in the table as the result's own error.
		this.cypherResult = res.ok
			? res.data
			: { built: false, columns: [], rows: [], error: res.detail };
	}

	runExample(query: string): void {
		this.cypherText = query;
		this.cypherOpen = true;
		void this.runQuery();
	}

	/** The entity search: a match list for two letters or more, a quarter second after the last key. */
	searchInput(): void {
		const dataset = this.dataset;
		const q = this.searchQ.trim();
		clearTimeout(this.#searchTimer);
		if (q.length < 2 || dataset === null) {
			this.matches = [];
			this.dropdownOpen = false;
			return;
		}
		this.#searchTimer = setTimeout(() => {
			graphMatches({ dataset, at: reading.at(dataset), q }).then(
				(r) => {
					if (this.searchQ.trim() !== q || this.dataset !== dataset) return;
					this.matches = r.matches;
					this.dropdownOpen = true;
				},
				(err: unknown) => {
					if (this.searchQ.trim() !== q || this.dataset !== dataset) return;
					this.matches = [];
					this.dropdownOpen = false;
					// A version gone is the page's to read again: the panel says so with its Refresh, where no match would.
					if (isVersionGone(err))
						this.failure = { what: 'The entities could not be searched.', error: err };
				},
			);
		}, 250);
	}

	/** Lay the answer out for the canvas as the panel stands with it: an entity's detail opens beside the graph and takes
	 *  some of its width, so the panel is let draw that first. */
	async #place(
		mine: number,
		{ nodes, edges }: { nodes: GraphNodes; edges: GraphEdges },
	): Promise<void> {
		await tick();
		if (mine !== this.#loadSeq) return;
		this.steps.lay({ nodes, edges });
		this.isolated = null;
	}
}

export const graphExplorer = new GraphExplorer();
