/**
 * The steps a reader takes on a graph drawn: a node expanded in place and collapsed again, the graph narrowed to a node
 * and its neighbours, the paths between two nodes found; each undone and done again. The knowledge graph
 * (`./graph-explorer.svelte.ts`) and a plain table's set-up graph (`PlainGraphPanel.svelte`) each hold one, and give it
 * the reads that grow theirs. Held in a module and not in a panel, which the dock mounts again when it moves it.
 *
 * Every step is one state of the view (`GraphState`), so undo goes back to a whole one, a graph laid out afresh among
 * them. A node keeps the place it was first given for as long as its graph is shown, whatever is hidden and shown again
 * meanwhile: nothing the reader knows moves. Nothing is written anywhere.
 */
import { graphNodesOf, Rows } from '@workbench/explorer-api';
import type { FoundPaths, GraphPart, Grown } from '#lib/api/graph.api.ts';
import { fitOf, layoutAround, layoutGraph, otherShape, type LaidOut } from './force-layout.ts';
import {
	neighbourhood,
	visible,
	withoutExpansion,
	type Expansion,
	type GraphState,
} from './graph-parts.ts';
import { typesMet } from './type-icons.ts';

export const NO_GRAPH: GraphPart = {
	nodes: graphNodesOf(Rows.empty()),
	edges: {
		length: 0,
		source: [],
		target: [],
		description: [],
		type: [],
		weight: new Float64Array(0),
	},
};

/** The most neighbours one expansion adds, as the viewer bounds it, and the most nodes a graph grows to. */
const EXPANSION = 100;
export const MOST_NODES = 2_000;
/** How many steps can be undone. */
const KEPT_STEPS = 50;

/** The reads that grow a graph. */
export interface GraphReads {
	/** The neighbours of `id` past those `shown`, at most `limit`, the heaviest joined first. */
	neighbours: (id: string, shown: readonly string[], limit: number) => Promise<Grown>;
	paths: (from: string, to: string) => Promise<FoundPaths>;
}

/** What the last act did, which the canvas says. */
export type GraphSaid =
	| { kind: 'expanded'; id: string; added: readonly string[]; more: number }
	| { kind: 'nothing'; id: string }
	| { kind: 'full' }
	| { kind: 'failed'; what: string; error: unknown };

export class GraphSteps {
	readonly #reads: GraphReads;
	#state = $state.raw<GraphState>({ base: NO_GRAPH, expansions: [], only: null, paths: null });
	#past = $state.raw<readonly GraphState[]>([]);
	#future = $state.raw<readonly GraphState[]>([]);
	/** The graph as it is drawn, and where. */
	shown = $state.raw<GraphPart>(NO_GRAPH);
	laid = $state.raw<LaidOut>(layoutGraph(NO_GRAPH.nodes, NO_GRAPH.edges));
	fitBounds = $state.raw(fitOf(new Float32Array(0), new Float32Array(0)));
	/** The types of the nodes drawn since its dataset was opened, in the order they were met, which they take their colours
	 *  in (`typeSlots`). */
	types = $state.raw<readonly string[]>([]);
	/** Where every node of each graph was put, for as long as it can be gone back to. */
	readonly #places = new WeakMap<GraphPart, Map<string, readonly [number, number]>>();
	#laidFor: number | undefined;
	/** How wide the canvas is for its height, as the panel drawing the graph measures it. */
	measure: () => number | undefined = () => undefined;

	said = $state.raw<GraphSaid | null>(null);
	/** The nodes being expanded now. */
	growing = $state.raw<ReadonlySet<string>>(new Set());
	/** The node paths are asked from, while the second is being picked. */
	pathFrom = $state<string | null>(null);
	/** The second one, while the paths are searched. */
	searching = $state<string | null>(null);
	/** The path followed, of those found: another object each time one is chosen, so that the one followed, chosen again,
	 *  is brought into view again. */
	#following = $state.raw({ path: 0 });
	/** Numbers the reads, so one the reader has moved on from changes nothing. */
	#seq = 0;

	constructor(reads: GraphReads) {
		this.#reads = reads;
	}

	get base(): GraphPart {
		return this.#state.base;
	}
	get only(): string | null {
		return this.#state.only;
	}
	get paths(): FoundPaths | null {
		return this.#state.paths;
	}
	get canUndo(): boolean {
		return this.#past.length > 0;
	}
	get canRedo(): boolean {
		return this.#future.length > 0;
	}
	/** Which of the paths found is followed. */
	get followed(): number {
		return this.#following.path;
	}
	/** The route followed, by its nodes: a list of its own each time one is chosen. */
	get route(): readonly string[] | null {
		return this.#state.paths?.routes[this.#following.path]?.slice() ?? null;
	}
	/** Follow another of the paths found, or the same one again. */
	follow(path: number): void {
		this.#following = { path };
	}

	has(id: string): boolean {
		return this.laid.idToIdx.has(id);
	}
	nameOf(id: string): string {
		const i = this.laid.idToIdx.get(id);
		return i === undefined ? id : (this.shown.nodes.name[i] ?? id);
	}
	/** What expanding `id` added, where it is expanded now. */
	expansionOf(id: string): Expansion | null {
		return this.#state.expansions.find((e) => e.of === id) ?? null;
	}
	/** The nodes shown while the graph is narrowed to one. */
	narrowed(): string[] {
		return this.only === null ? [] : [...neighbourhood(this.shown, this.only)];
	}

	/** Start afresh on `base`: another dataset, or the same one read again. `types` are those that come before the ones it
	 *  draws. */
	open(base: GraphPart, types: readonly string[] = []): void {
		this.#past = [];
		this.#future = [];
		this.types = types;
		this.#draw({ base, expansions: [], only: null, paths: null });
	}

	/** Lay another answer of the same graph out (the overview, an entity's own neighbourhood), a step like any other. */
	lay(base: GraphPart): void {
		if (this.base === NO_GRAPH) return this.open(base, this.types);
		this.#step({ base, expansions: [], only: null, paths: null });
	}

	/** Expand `id` in place, or take away what expanding it added. */
	async toggle(id: string): Promise<void> {
		if (this.expansionOf(id) !== null) return this.collapse(id);
		if (this.growing.has(id)) return;
		const room = MOST_NODES - this.shown.nodes.length;
		if (room <= 0) {
			this.said = { kind: 'full' };
			return;
		}
		const base = this.base;
		const seq = ++this.#seq;
		this.growing = new Set([...this.growing, id]);
		try {
			// Those hidden by a focus are drawn already, so they are no news either.
			const drawn = visible({ ...this.#state, only: null }).nodes.id;
			const { part, more } = await this.#reads.neighbours(id, drawn, Math.min(EXPANSION, room));
			// The reader laid out another graph meanwhile, or took this one's node away.
			if (this.base !== base || seq !== this.#seq || !this.has(id)) return;
			if (part.nodes.length === 0) {
				this.said = { kind: 'nothing', id };
				return;
			}
			this.#step({
				...this.#state,
				expansions: [...this.#state.expansions, { of: id, part, more }],
				// A graph narrowed to one node grows into sight around any other only once it is whole.
				only: this.only === id ? id : null,
			});
			this.said = { kind: 'expanded', id, added: part.nodes.id, more };
		} catch (error) {
			if (this.base === base && seq === this.#seq)
				this.said = { kind: 'failed', what: 'The neighbours could not be read.', error };
		} finally {
			this.growing = new Set([...this.growing].filter((held) => held !== id));
		}
	}

	collapse(id: string): void {
		const { base, expansions, only, paths } = this.#state;
		const left = withoutExpansion(base, expansions, id);
		if (left.length === expansions.length) return;
		this.#step({ base, expansions: left, only, paths });
	}

	/** Show `id` and its neighbours alone, or everything again with null. */
	narrow(id: string | null): void {
		if (id !== this.only) this.#step({ ...this.#state, only: id });
	}

	/** Ask for the paths from `id`: the next node picked is where they lead. */
	startPath(id: string): void {
		this.#seq += 1;
		this.said = null;
		this.pathFrom = id;
	}
	cancelPath(): void {
		this.#seq += 1;
		this.pathFrom = null;
		this.searching = null;
	}

	/** The paths from the node they are asked from to `to`; answers whether there were any to show. */
	async pathTo(to: string): Promise<boolean> {
		const from = this.pathFrom;
		if (from === null || from === to) return false;
		const seq = ++this.#seq;
		const base = this.base;
		this.searching = to;
		try {
			const paths = await this.#reads.paths(from, to);
			if (seq !== this.#seq || this.base !== base) return false;
			this.pathFrom = null;
			this.#step({ ...this.#state, paths });
			return paths.routes.length > 0;
		} catch (error) {
			if (seq === this.#seq) {
				this.pathFrom = null;
				this.said = { kind: 'failed', what: 'The paths could not be searched.', error };
			}
			return false;
		} finally {
			if (seq === this.#seq) this.searching = null;
		}
	}

	closePaths(): void {
		if (this.paths !== null) this.#step({ ...this.#state, paths: null });
	}

	undo(): void {
		const was = this.#past.at(-1);
		if (was === undefined) return;
		this.#past = this.#past.slice(0, -1);
		this.#future = [this.#state, ...this.#future];
		this.#draw(was);
	}
	redo(): void {
		const [next, ...rest] = this.#future;
		if (next === undefined) return;
		this.#past = [...this.#past, this.#state];
		this.#future = rest;
		this.#draw(next);
	}

	/** The reader asked for a fit: a graph no step has changed is laid out again where its canvas has taken another shape
	 *  since; one grown keeps every node where it is. */
	fitAsked(): boolean {
		const { base, expansions, paths } = this.#state;
		if (expansions.length > 0 || paths !== null || !otherShape(this.#laidFor, this.measure()))
			return false;
		this.#places.delete(base);
		this.#draw(this.#state);
		return true;
	}

	#step(next: GraphState): void {
		this.#past = [...this.#past, this.#state].slice(-KEPT_STEPS);
		this.#future = [];
		this.#draw(next);
	}

	#draw(next: GraphState): void {
		const another = next.base !== this.base || this.#places.get(next.base) === undefined;
		this.#seq += 1;
		this.said = null;
		this.pathFrom = null;
		this.searching = null;
		if (next.paths !== this.paths) this.follow(0);
		this.#state = next;
		this.shown = visible(next);
		this.types = typesMet(this.types, this.shown.nodes.type);
		let places = this.#places.get(next.base);
		if (places === undefined) {
			this.#laidFor = this.measure();
			const { nodes, edges } = next.base;
			places = placesOf(nodes.id, layoutGraph(nodes, edges, this.#laidFor));
			this.#places.set(next.base, places);
		}
		const laid = layoutAround(this.shown.nodes, this.shown.edges, places);
		for (const [id, at] of placesOf(this.shown.nodes.id, laid))
			if (!places.has(id)) places.set(id, at);
		// Another graph is fitted to; this one changed keeps the camera.
		if (another) delete laid.from;
		this.laid = laid;
		this.fitBounds = fitOf(laid.x, laid.y);
	}
}

const placesOf = (
	ids: readonly string[],
	{ x, y }: LaidOut,
): Map<string, readonly [number, number]> => new Map(ids.map((id, i) => [id, [x[i]!, y[i]!]]));
