/**
 * The dataset's knowledge graph as the Graph panel explores it: the subgraph laid out (the overview, or one
 * entity's neighbourhood), the entity selected with its clips and neighbours, the trail of entities visited,
 * the entity search and the Cypher console.
 *
 * A module and not the panel's state, because the dock remounts a panel it moves, maximizes or pops out
 * (`#lib/dock/Dock.svelte`'s panel rule): a maximized graph shows the entity it showed docked. `open` starts
 * another dataset afresh.
 *
 * THE SELECTION IS SHARED. Selecting an entity searches the dataset for its name (`explore`), so the Results
 * panel lists the rows that mention it and the Atlas lights them up; entities are linked to the text by name
 * only (the graph's own help says so), and a text search is the one door that reads rows by what they say.
 * A clip opens in the Player panel. Reads go through `#lib/api/graph.api.ts`, as the person; only the latest
 * load writes the state, so an answer for an entity the reader has left is dropped.
 */
import { tick } from 'svelte';
import {
	graphNodesOf,
	Rows,
	type GraphCypherResponse,
	type GraphEdges,
	type GraphEntityResponse,
	type GraphMatch,
	type GraphNodes,
} from '@workbench/explorer-api';
import { activeView } from '@workbench/explorer-api/descriptor';
import { graphEntity, graphMatches, graphSubgraph, runCypher } from '#lib/api/graph.api.ts';
import { reading } from '#lib/api/reading.ts';
import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
import { timed, timedRead } from '#lib/reads.svelte.ts';
import { dockControl } from '#lib/dock/dock-control.svelte.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import { fitOf, layoutGraph, otherShape, type LaidOut } from './force-layout.ts';

export type GraphView = 'graph' | 'table' | 'json';

const NO_NODES: GraphNodes = graphNodesOf(Rows.empty());
const NO_EDGES: GraphEdges = {
	length: 0,
	source: [],
	target: [],
	description: [],
	type: [],
	weight: new Float64Array(0),
};

class GraphExplorer {
	/** The dataset this state is for. */
	dataset = $state<string | null>(null);
	view = $state<GraphView>('graph');
	loading = $state(false);
	/** Why the last subgraph or entity could not be read. */
	failure = $state.raw<{ what: string; error: unknown } | null>(null);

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

	/** The nodes and edges answered, as columns. */
	nodes = $state.raw<GraphNodes>(NO_NODES);
	edges = $state.raw<GraphEdges>(NO_EDGES);
	/** Where they are laid out: a new layout is a new object, and the camera is fitted to it. */
	laid = $state.raw<LaidOut>(layoutGraph(NO_NODES, NO_EDGES));
	fitBounds = $state.raw(fitOf(new Float32Array(0), new Float32Array(0)));
	/** The type the legend shows alone; null shows every one. */
	isolated = $state<string | null>(null);

	/** How wide the graph's canvas is for its height now, as the panel drawing it measures it: what a graph is laid out
	 *  for. */
	measure: () => number | undefined = () => undefined;
	/** The shape the graph shown was laid out for. */
	#laidFor: number | undefined;

	#loadSeq = 0;
	#cypherSeq = 0;
	#searchTimer: ReturnType<typeof setTimeout> | undefined;
	/** The load the reader last asked for, which "Try again" repeats. */
	#lastLoad: () => Promise<void> = () => this.loadOverview();
	/** The dataset whose first layout was asked for: it is asked once, and a failure waits for Try again. */
	#attempted: string | null = null;

	/**
	 * Start `dataset` afresh, with `entity` selected when a link names one. For the dataset already open, a
	 * link naming another entity selects it (its search is the link's own, so the results are left to it).
	 */
	open(dataset: string, entity: string | null = null): void {
		if (this.dataset === dataset) {
			if (entity !== null && entity !== this.selectedId) {
				this.selectedId = entity;
				if (this.#attempted === dataset) void this.selectEntity(entity, { filter: false });
			}
			return;
		}
		this.#attempted = null;
		this.#loadSeq++;
		this.#cypherSeq++;
		clearTimeout(this.#searchTimer);
		this.dataset = dataset;
		this.view = 'graph';
		this.loading = false;
		this.failure = null;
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
		this.#layout(NO_NODES, NO_EDGES);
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
		if (this.selectedId !== null) void this.selectEntity(this.selectedId, { filter: false });
		else void this.loadOverview();
	}

	/** The page reads `dataset` at newer versions (the status bar's Refresh): what is shown is asked again at them when
	 *  the panel next lays it out (`ensureLoaded`), the entity selected kept. */
	readAgain(dataset: string): void {
		if (this.dataset === dataset && this.#attempted === dataset) this.#attempted = null;
	}

	/** The person's Try again: the read that failed is asked once more. */
	retry(): Promise<void> {
		return this.#lastLoad();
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
	 * Select an entity: its neighbourhood is laid out, its panel opens, and (unless `filter` is off, as when
	 * a link restores the selection beside its own search) the results search for its name.
	 */
	async selectEntity(id: string, { filter = true }: { filter?: boolean } = {}): Promise<void> {
		const dataset = this.dataset;
		if (dataset === null) return;
		const mine = ++this.#loadSeq;
		this.#lastLoad = () => this.selectEntity(id, { filter });
		this.dropdownOpen = false;
		this.view = 'graph';
		this.loading = true;
		this.failure = null;
		try {
			// The two reads run at once: what is shown took as long as the slower.
			const [{ value: sub, ms: subMs }, { value: d, ms: entityMs }] = await Promise.all([
				timedRead(graphSubgraph({ dataset, at: reading.at(dataset), entityId: id, limit: 60 })),
				timedRead(graphEntity({ dataset, at: reading.at(dataset), entityId: id })),
			]);
			if (mine !== this.#loadSeq) return;
			this.readMs = subMs === null || entityMs === null ? null : Math.max(subMs, entityMs);
			this.selectedId = id;
			this.detail = d;
			this.detailOpen = true;
			// Revisiting a crumb truncates the trail back to it; a new hop appends.
			const at = this.trail.findIndex((c) => c.id === id);
			const label = d.entity?.name ?? id;
			this.trail = at >= 0 ? this.trail.slice(0, at + 1) : [...this.trail, { id, name: label }];
			await this.#place(mine, sub);
			if (mine !== this.#loadSeq) return;
			if (filter && d.entity) this.#searchFor(d.entity.name);
		} catch (err) {
			if (mine === this.#loadSeq)
				this.failure = { what: 'This entity could not be loaded.', error: err };
		} finally {
			if (mine === this.#loadSeq) this.loading = false;
		}
	}

	/** The results list the rows that name the entity, within the filters set (the topic among them), and the Results
	 *  panel comes in front. */
	#searchFor(name: string): void {
		const view = activeView();
		if (!view.hasMode('fts')) return;
		explore.apply({ ...explore.spec, q: name, image: undefined, mode: 'fts' });
		// A maximized graph lists the rows itself, as the page it stands in for did.
		if (dockControl.maximized !== 'graph') dockControl.reveal('results');
	}

	/** Open a clip in the inspector, at the moment it mentions the entity, titled and worded as the clip is. */
	playClip(clip: {
		doc_id: string;
		start: number;
		end: number;
		title: string;
		text: string;
	}): void {
		const view = activeView();
		// The row the results already hold for this clip (the search for the entity found it) is opened as it
		// is: a page corpus's clip names its document, not which of its pages, and the hit names both.
		// Read from the hits' columns: the document key and the body.
		const hits = explore.hits;
		const docs = hits.texts(view.docKeyField);
		const bodies = view.bodyField ? hits.texts(view.bodyField) : [];
		const at = docs.findIndex((doc, i) => doc === clip.doc_id && (bodies[i] ?? '') === clip.text);
		if (at >= 0) {
			explore.active = hits.row(at);
			dockControl.inspect();
			return;
		}
		const shown: Record<string, unknown> = {};
		const titleField = view.titleFields[0];
		if (titleField) shown[titleField] = clip.title;
		if (view.bodyField) shown[view.bodyField] = clip.text;
		explore.active = explore.playerRow(clip.doc_id, clip.start, clip.end, {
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
		if (mine === this.#loadSeq) this.#layout(nodes, edges);
	}

	/** The reader asked for a fit: the graph is laid out again where its canvas has taken another shape since. */
	fitAsked(): void {
		if (!otherShape(this.#laidFor, this.measure())) return;
		const isolated = this.isolated;
		this.#layout(this.nodes, this.edges);
		this.isolated = isolated;
	}

	/** Lay `nodes` out (`./force-layout.ts`) and fit the camera to them once. */
	#layout(nodes: GraphNodes, edges: GraphEdges): void {
		this.nodes = nodes;
		this.edges = edges;
		this.#laidFor = this.measure();
		this.laid = layoutGraph(nodes, edges, this.#laidFor);
		this.fitBounds = fitOf(this.laid.x, this.laid.y);
		this.isolated = null;
	}
}

export const graphExplorer = new GraphExplorer();
