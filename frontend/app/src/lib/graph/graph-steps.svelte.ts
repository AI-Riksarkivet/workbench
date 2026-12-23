/**
 * The steps a reader takes on a graph drawn: a node expanded in place and collapsed again, moved, the graph narrowed to a
 * node and its neighbours, the paths between two nodes found; each undone and done again. The knowledge graph
 * (`./graph-explorer.svelte.ts`) and a plain table's set-up graph (`PlainGraphPanel.svelte`) each hold one, and give it
 * the reads that grow theirs. Held in a module and not in a panel, which the dock mounts again when it moves it.
 *
 * Every step is one state of the view (`GraphState`), so undo goes back to a whole one, a graph laid out afresh among
 * them. A node keeps the place it was first given, or the one the reader moved it to, for as long as the answer that
 * brought it is part of the graph, whatever is hidden and shown again meanwhile: nothing the reader knows moves by itself.
 * Nothing is written anywhere.
 */
import { graphNodesOf, Rows } from '@workbench/explorer-api';
import type { FoundPaths, GraphPart, Grown } from '#lib/api/graph.api.ts';
import {
	fitOf,
	layoutAround,
	layoutGraph,
	layoutWithin,
	otherShape,
	type LaidOut,
} from './force-layout.ts';
import {
	hanging,
	neighbourhood,
	untouched,
	visible,
	withoutExpansion,
	type Expansion,
	type GraphState,
	type Place,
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
	#state = $state.raw<GraphState>(untouched(NO_GRAPH));
	#past = $state.raw<readonly GraphState[]>([]);
	#future = $state.raw<readonly GraphState[]>([]);
	/** The graph as it is drawn, and where. */
	shown = $state.raw<GraphPart>(NO_GRAPH);
	laid = $state.raw<LaidOut>(layoutGraph(NO_GRAPH.nodes, NO_GRAPH.edges));
	fitBounds = $state.raw(fitOf(new Float32Array(0), new Float32Array(0)));
	/** The types of the nodes drawn since its dataset was opened, in the order they were met, which they take their colours
	 *  in (`typeSlots`). */
	types = $state.raw<readonly string[]>([]);
	/** The whole graph and where it stands, what a narrowing hides with it. */
	#whole: { part: GraphPart; laid: LaidOut } = { part: this.shown, laid: this.laid };
	/** Where the nodes of each answer stood when it was first drawn, for as long as it can be gone back to, and the shape
	 *  of the canvas a graph was laid out for. */
	readonly #places = new WeakMap<GraphPart, ReadonlyMap<string, Place>>();
	readonly #shapes = new WeakMap<GraphPart, number | undefined>();
	/** How wide the canvas is for its height, as the panel drawing the graph measures it. */
	measure: () => number | undefined = () => undefined;

	said = $state.raw<GraphSaid | null>(null);
	/** The nodes being expanded now. */
	growing = $state.raw<ReadonlySet<string>>(new Set());
	/** The node being placed: the next click on the graph says where it stands. */
	placing = $state<string | null>(null);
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
		this.#draw(untouched(base));
	}

	/** Lay another answer of the same graph out (the overview, an entity's own neighbourhood), a step like any other. */
	lay(base: GraphPart): void {
		if (this.base === NO_GRAPH) return this.open(base, this.types);
		this.#step(untouched(base));
	}

	/** Expand `id` in place, or take away what expanding it added. */
	async toggle(id: string): Promise<void> {
		if (this.expansionOf(id) !== null) return this.collapse(id);
		if (this.growing.has(id)) return;
		const room = MOST_NODES - this.#whole.part.nodes.length;
		if (room <= 0) {
			this.said = { kind: 'full' };
			return;
		}
		const base = this.base;
		const seq = ++this.#seq;
		this.growing = new Set([...this.growing, id]);
		try {
			// Those hidden by a focus are drawn already, so they are no news either.
			const drawn = this.#whole.part.nodes.id;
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
		const { base, expansions } = this.#state;
		const left = withoutExpansion(base, expansions, id);
		if (left.length === expansions.length) return;
		this.#step({ ...this.#state, expansions: left });
	}

	/** Show `id` and its neighbours alone, or everything again with null. */
	narrow(id: string | null): void {
		if (id !== this.only) this.#step({ ...this.#state, only: id });
	}

	/** What hangs on `id` alone, and goes where it goes: in the whole graph, whatever a narrowing hides. */
	hangingOn(id: string): string[] {
		return hanging(this.#whole.part, id);
	}

	/** Move `id` by `by`, in the layout's own units, and what hangs on it along with it. What the reader was doing besides
	 *  goes on: a read under way, or picking where the paths lead. `still` is a move that goes on from the last one, which
	 *  one undo takes back whole. */
	move(id: string, [dx, dy]: Place, still = false): void {
		if (!this.has(id)) return;
		const { idToIdx, x, y } = this.#whole.laid;
		const moved = new Map(this.#state.moved);
		for (const carried of [id, ...this.hangingOn(id)]) {
			const i = idToIdx.get(carried)!;
			moved.set(carried, [x[i]! + dx, y[i]! + dy]);
		}
		if (!still) this.#keep();
		this.#show({ ...this.#state, moved });
	}

	/** Ask where `id` goes: the next click on the graph is it. */
	startPlacing(id: string): void {
		this.cancelPicking();
		this.said = null;
		this.placing = id;
	}
	/** Stand the node being placed at `at`, a place of the layout. */
	place([x, y]: Place): void {
		const id = this.placing;
		const i = id === null ? undefined : this.laid.idToIdx.get(id);
		this.placing = null;
		if (id !== null && i !== undefined) this.move(id, [x - this.laid.x[i]!, y - this.laid.y[i]!]);
	}

	/** Ask for the paths from `id`: the next node picked is where they lead. */
	startPath(id: string): void {
		this.cancelPicking();
		this.said = null;
		this.pathFrom = id;
	}
	/** Pick neither where a node goes nor where paths lead any more. */
	cancelPicking(): void {
		this.#seq += 1;
		this.placing = null;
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
	 *  since, a step like any other; one grown, or with a node moved, keeps every node where it is. */
	fitAsked(): boolean {
		const { base, expansions, paths, moved, only } = this.#state;
		const changed = expansions.length > 0 || paths !== null || moved.size > 0;
		if (changed || !otherShape(this.#shapes.get(base), this.measure())) return false;
		this.#step({ ...untouched({ ...base }), only });
		return true;
	}

	/** Keep the state shown for undo to go back to. */
	#keep(): void {
		this.#past = [...this.#past, this.#state].slice(-KEPT_STEPS);
		this.#future = [];
	}

	/** Take a step to `next`. What it leaves of the graph no more is neither what it is narrowed to, nor has a place the
	 *  reader gave it when it comes back. */
	#step(next: GraphState): void {
		const { only } = next;
		const held = new Set(visible({ ...next, only: null }).nodes.id);
		this.#keep();
		this.#draw({
			...next,
			only: only !== null && held.has(only) ? only : null,
			moved: new Map([...next.moved].filter(([id]) => held.has(id))),
		});
	}

	/** Show another state, whatever was being read or picked for the one before it given up. */
	#draw(next: GraphState): void {
		this.cancelPicking();
		this.said = null;
		if (next.paths !== this.paths) this.follow(0);
		this.#show(next);
	}

	#show(next: GraphState): void {
		const { base, expansions, paths, only, moved } = next;
		const another = base !== this.base || !this.#places.has(base);
		const narrowed = only !== null && only !== this.only;
		const was = this.#state;
		const grew = new Set(expansions.filter((e) => !was.expansions.includes(e)).map((e) => e.of));
		// Those a narrowing hid were there already, so they are no news.
		const drawn = this.#whole.laid.idToIdx;
		if (!this.#places.has(base)) {
			const shape = this.measure();
			this.#shapes.set(base, shape);
			this.#keepPlaces(base, layoutGraph(base.nodes, base.edges, shape));
		}
		const grown = [...expansions, ...(paths ? [paths] : [])].map(({ part }) => part);
		// A node several answers hold stands where the first of them has it.
		const held = [base, ...grown].reverse().flatMap((part) => [...(this.#places.get(part) ?? [])]);
		const part = visible({ ...next, only: null });
		const whole = layoutAround(part.nodes, part.edges, new Map([...held, ...moved]));
		for (const each of grown) if (!this.#places.has(each)) this.#keepPlaces(each, whole);
		this.#whole = { part, laid: whole };
		this.#state = next;
		this.shown = only === null ? part : visible(next);
		const { nodes, edges } = this.shown;
		this.types = typesMet(this.types, nodes.type);
		const laid = only === null ? whole : layoutWithin(nodes, edges, whole);
		// Another graph is fitted to; this one changed keeps the camera, which is there to show a node's neighbourhood whole,
		// or a node grown and all that was not drawn before.
		if (another) delete laid.from;
		else
			laid.sight = nodes.id.flatMap((id, i) =>
				narrowed || grew.has(id) || !drawn.has(id) ? [i] : [],
			);
		this.laid = laid;
		this.fitBounds = fitOf(laid.x, laid.y);
	}

	#keepPlaces(part: GraphPart, { idToIdx, x, y }: LaidOut): void {
		const places = new Map<string, Place>();
		for (const id of part.nodes.id) {
			const i = idToIdx.get(id);
			if (i !== undefined) places.set(id, [x[i]!, y[i]!]);
		}
		this.#places.set(part, places);
	}
}
