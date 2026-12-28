/**
 * A graph drawn and the steps its reader takes on it: a node selected, expanded in place and collapsed again, moved, the
 * graph narrowed to a node and its neighbours, the paths between two nodes found; each gone back from and forward to again.
 * An app makes one a graph, gives it the reads that grow it, and keeps it where it outlives the view.
 *
 * Every step is one state of the view (`GraphStand`), so going back goes to a whole one, a graph laid out afresh among
 * them, with what its holder shows beside it as the reader left it (`beside`): what is selected, its detail and the rows
 * listed. A node keeps the place it was first given, or the one the reader moved it to, for as long as the answer that
 * brought it is part of the graph, whatever is hidden and shown again meanwhile: nothing the reader knows moves by itself.
 * One packed apart, as it relates to nothing, stands beside those a step joins it to for as long as one does. Nothing is
 * written anywhere.
 */
import {
	fitOf,
	layoutAround,
	layoutGraph,
	layoutWithin,
	otherShape,
	shapeOf,
	type LaidOut,
} from './force-layout.ts';
import {
	hanging,
	neighbourhood,
	untouched,
	visible,
	weightOf,
	withoutExpansion,
	type Expansion,
	type FoundPaths,
	type GraphPart,
	type GraphStand,
	type Grown,
	type NamedPaths,
	type Place,
} from './graph-parts.ts';
import { layoutApart } from './layout-apart.ts';
import { TypesMet } from './types-met.svelte.ts';

export const NO_GRAPH: GraphPart = {
	nodes: { length: 0, id: [], name: [], type: [] },
	edges: { length: 0, source: [], target: [] },
};

/** The most neighbours one expansion adds, and the most nodes a graph grows to. */
const EXPANSION = 100;
export const MOST_NODES = 2_000;
/** The most nodes a graph is laid out with as it is drawn, within a few frames; a larger one is laid out apart. */
const LAID_AT_ONCE = 200;
/** How many steps can be gone back. */
const KEPT_STEPS = 50;

/** The reads that grow a graph. What cannot be asked is not offered; `signal` gives a read up. */
export interface GraphSource {
	/** The neighbours of `id` past those `shown`, at most `limit`, the most related first. */
	expand?: (
		of: { id: string; shown: readonly string[]; limit: number },
		signal: AbortSignal,
	) => Promise<Grown>;
	/** The shortest paths between two nodes. */
	paths?: (between: { from: string; to: string }, signal: AbortSignal) => Promise<FoundPaths>;
}

/** Several nodes the reader named by one act, and what they are called together. */
export interface Named {
	ids: readonly string[];
	what: string;
}

/** Why the last act drew nothing, which the canvas says. */
export type GraphSaid =
	| { kind: 'nothing'; id: string }
	| { kind: 'full' }
	| { kind: 'failed'; what: string; error: unknown };

/** Gives back what stood beside a drawing when it was asked for. */
export type GiveBack = () => void;

/** A state of the view as the reader left it: the drawing, the path followed of those found, the type shown alone, and what
 *  gives back the rest. */
interface Left {
	state: GraphStand;
	path: number;
	isolated: string | null;
	giveBack: GiveBack;
}

/** Whether two states draw the same: what was selected in between draws nothing. */
const drawAlike = (a: GraphStand, b: GraphStand): boolean =>
	a.base === b.base &&
	a.expansions === b.expansions &&
	a.only === b.only &&
	a.paths === b.paths &&
	a.moved === b.moved;

export class GraphState {
	readonly #source: GraphSource;
	/** The types drawn, which take their colours in the order they were met. */
	readonly types: TypesMet;
	#state = $state.raw<GraphStand>(untouched(NO_GRAPH));
	#past = $state.raw<readonly Left[]>([]);
	#future = $state.raw<readonly Left[]>([]);
	/** The graph as it is drawn, and where. */
	shown = $state.raw<GraphPart>(NO_GRAPH);
	laid = $state.raw<LaidOut>(layoutGraph(NO_GRAPH.nodes, NO_GRAPH.edges));
	fitBounds = $state.raw(fitOf(new Float32Array(0), new Float32Array(0)));
	/** The whole graph and where it stands, what a narrowing hides with it. */
	#whole: { part: GraphPart; laid: LaidOut } = { part: this.shown, laid: this.laid };
	/** Where the nodes of each answer stood when it was first drawn, for as long as it can be gone back to, with those of
	 *  the graph packed apart until it joined them; those packed apart in a graph laid out; and the shape of the canvas it
	 *  was laid out for. */
	readonly #places = new WeakMap<GraphPart, ReadonlyMap<string, Place>>();
	readonly #packed = new WeakMap<GraphPart, ReadonlyMap<string, Place>>();
	readonly #shapes = new WeakMap<GraphPart, number | undefined>();
	/** The graphs laid out before they are drawn (`arrange`), and the shape each was laid out for. */
	readonly #arranged = new WeakMap<GraphPart, { laid: LaidOut; shape: number | undefined }>();
	/** How large the canvas is, CSS px, which a graph is laid out for: the view of it says so for as long as it stands. */
	measure: () => { width: number; height: number } | undefined = () => undefined;
	/** What stands beside the drawing now, held by the graph's holder: what this answers gives it back. */
	beside: () => GiveBack = () => () => {};

	/** What stands with the drawing now, for a step made later of an answer asked for now (`lay`): the node selected, and
	 *  what stands beside it. */
	standing(): GiveBack {
		const { selected } = this;
		const giveBack = this.beside();
		return () => {
			this.selected = selected;
			giveBack();
		};
	}

	/** The node selected, by its id, whether it is drawn or not. */
	selected = $state<string | null>(null);
	said = $state.raw<GraphSaid | null>(null);
	/** The node being expanded now, while its neighbours are read. */
	growing = $state<string | null>(null);
	/** The type the legend shows alone; null shows every one. */
	isolated = $state<string | null>(null);
	/** The node being placed: the next click on the graph says where it stands. */
	placing = $state<string | null>(null);
	/** The node paths are asked from, while the second is being picked. */
	pathFrom = $state<string | null>(null);
	/** The second one, while the paths are searched. */
	searching = $state<string | null>(null);
	/** The path followed, of those found: another object each time one is chosen, so that the one followed, chosen again,
	 *  is brought into view again. */
	#following = $state.raw({ path: 0 });
	/** The read waited for: one the reader has moved on from is given up, and changes nothing. */
	#reading = new AbortController();

	constructor(source: GraphSource = {}, types = new TypesMet()) {
		this.#source = source;
		this.types = types;
	}

	/** Whether a node can be expanded, and paths be asked for. */
	get expands(): boolean {
		return this.#source.expand !== undefined;
	}
	get findsPaths(): boolean {
		return this.#source.paths !== undefined;
	}
	#giveUp(): void {
		this.#reading.abort();
		this.growing = null;
		this.searching = null;
	}
	/** Give up the read waited for; the signal of the next. */
	#read(): AbortSignal {
		this.#giveUp();
		this.#reading = new AbortController();
		return this.#reading.signal;
	}

	/** How many relationships the edges drawn stand for: each weighs as many as run from its one end to its other. */
	get relationships(): number {
		return this.laid.edgeRow.reduce((sum, e) => sum + weightOf(this.shown.edges, e), 0);
	}

	get base(): GraphPart {
		return this.#state.base;
	}
	get only(): string | null {
		return this.#state.only;
	}
	get paths(): NamedPaths | null {
		return this.#state.paths;
	}
	/** What the step before did, which `back` goes back to before; null where none was taken. */
	get behind(): string | null {
		return this.#past.length > 0 ? this.#state.did : null;
	}
	/** What the step gone back from did, which `forward` goes to after; null where there is none. */
	get ahead(): string | null {
		return this.#future[0]?.state.did ?? null;
	}
	/** Which of the paths found is followed. */
	get followed(): number {
		return this.#following.path;
	}
	/** The route followed, by its nodes: a list of its own each time one is chosen. */
	get route(): readonly string[] | null {
		return this.#state.paths?.routes[this.#following.path]?.slice() ?? null;
	}
	/** Follow another of the paths found, or the same one again; answers its nodes, and what they are called together. */
	follow(path: number): Named | null {
		this.#following = { path };
		const { route, paths } = this;
		return route === null || paths === null ? null : { ids: route, what: paths.what };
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
	/** The nodes expanded that have more neighbours than an expansion adds, and how many: narrowed to one node, the graph
	 *  means to show that one's alone. */
	get unshown(): readonly { name: string; more: number }[] {
		return this.#state.expansions.flatMap(({ of, more }) =>
			more > 0 && (this.only === null || of === this.only) ? [{ name: this.nameOf(of), more }] : [],
		);
	}
	/** The nodes shown while the graph is narrowed to one. */
	narrowed(): string[] {
		return this.only === null ? [] : [...neighbourhood(this.shown, this.only)];
	}

	/** Lay `base` out for the canvas as it stands, before `open` or `lay` draws it: a large graph takes up to a second or
	 *  two, which pass off the thread that draws. Null for one there is nothing to wait for. One not arranged first, or
	 *  whose canvas has taken another shape since, is laid out as it is drawn. */
	arrange(base: GraphPart): Promise<void> | null {
		if (base.nodes.length <= LAID_AT_ONCE || this.#places.has(base)) return null;
		const shape = this.#shape();
		return layoutApart(base.nodes, base.edges, shape).then(
			(laid) => void this.#arranged.set(base, { laid, shape }),
			() => {
				// No worker runs here: it is laid out as it is drawn.
			},
		);
	}

	/** Start afresh on `base`: another graph, or the same one read again, the node selected kept. */
	open(base: GraphPart): void {
		this.#past = [];
		this.#future = [];
		this.isolated = null;
		this.#draw(untouched(base));
	}

	/** Lay another answer of the same graph out (an overview, one node's own neighbourhood), a step like any other, which
	 *  `did` says. `giveBack` gives back what stood with the one before it when the answer was asked for ({@link standing}). */
	lay(base: GraphPart, did: string, giveBack = this.standing()): void {
		if (this.base === NO_GRAPH) return this.open(base);
		this.#step(untouched(base, did), giveBack);
		this.isolated = null;
	}

	/** Select `id` where it stands: a step of its own, so that what was selected before it is gone back to. */
	select(id: string): void {
		if (id === this.selected) return;
		this.#keep();
		this.selected = id;
		this.said = null;
		this.#state = { ...this.#state, did: `${this.nameOf(id)} was selected` };
	}

	/** Expand `id` in place, or take away what expanding it added. */
	async toggle(id: string): Promise<void> {
		if (this.expansionOf(id) !== null) return this.collapse(id);
		const { expand } = this.#source;
		if (expand === undefined || this.growing === id) return;
		this.said = null;
		const room = MOST_NODES - this.#whole.part.nodes.length;
		if (room <= 0) {
			this.said = { kind: 'full' };
			return;
		}
		const base = this.base;
		const signal = this.#read();
		this.growing = id;
		try {
			// Those hidden by a focus are drawn already, so they are no news either.
			const drawn = this.#whole.part.nodes.id;
			const limit = Math.min(EXPANSION, room);
			const { part, more } = await expand({ id, shown: drawn, limit }, signal);
			// The reader laid out another graph meanwhile, or took this one's node away.
			if (this.base !== base || signal.aborted || !this.has(id)) return;
			if (part.nodes.length === 0) {
				this.said = { kind: 'nothing', id };
				return;
			}
			this.#step({
				...this.#state,
				expansions: [...this.#state.expansions, { of: id, part, more }],
				// A graph narrowed to one node grows into sight around any other only once it is whole.
				only: this.only === id ? id : null,
				did: `the neighbours of ${this.nameOf(id)} were added`,
			});
		} catch (error) {
			if (this.base === base && !signal.aborted)
				this.said = { kind: 'failed', what: 'The neighbours could not be read.', error };
		} finally {
			if (!signal.aborted) this.growing = null;
		}
	}

	collapse(id: string): void {
		const { base, expansions } = this.#state;
		const left = withoutExpansion(base, expansions, id);
		if (left.length === expansions.length) return;
		const did = `the neighbours of ${this.nameOf(id)} were taken away`;
		this.#step({ ...this.#state, expansions: left, did });
	}

	/** Show `id` and its neighbours alone, or everything again with null. */
	narrow(id: string | null): void {
		if (id === this.only) return;
		const did =
			id === null
				? 'everything was shown again'
				: `${this.nameOf(id)} and its neighbours were shown alone`;
		this.#step({ ...this.#state, only: id, did });
	}

	/** What hangs on `id` alone, and goes where it goes: in the whole graph, whatever a narrowing hides. */
	hangingOn(id: string): string[] {
		return hanging(this.#whole.part, id);
	}

	/** Move `id` by `by`, in the layout's own units, and what hangs on it along with it. What the reader was doing besides
	 *  goes on: a read under way, or picking where the paths lead. `still` is a move that goes on from the last one, the
	 *  two one step. */
	move(id: string, [dx, dy]: Place, still = false): void {
		if (!this.has(id)) return;
		const { idToIdx, x, y } = this.#whole.laid;
		const moved = new Map(this.#state.moved);
		for (const carried of [id, ...this.hangingOn(id)]) {
			const i = idToIdx.get(carried)!;
			moved.set(carried, [x[i]! + dx, y[i]! + dy]);
		}
		if (!still) this.#keep();
		this.said = null;
		this.#show({ ...this.#state, moved, did: `${this.nameOf(id)} was moved` });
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
		if (!this.findsPaths) return;
		this.cancelPicking();
		this.said = null;
		this.pathFrom = id;
	}
	/** Pick neither where a node goes nor where paths lead any more. */
	cancelPicking(): void {
		this.#giveUp();
		this.placing = null;
		this.pathFrom = null;
	}

	/** The paths from the node they are asked from to `to`, called `name` where it is not drawn, the first of them
	 *  followed; answers its nodes, null where there is none to show. */
	async pathTo(to: string, name = this.nameOf(to)): Promise<Named | null> {
		const [from, find] = [this.pathFrom, this.#source.paths];
		if (from === null || from === to || find === undefined) return null;
		const signal = this.#read();
		const base = this.base;
		const what = `${this.nameOf(from)} to ${name}`;
		this.searching = to;
		try {
			const paths = await find({ from, to }, signal);
			if (signal.aborted || this.base !== base) return null;
			this.pathFrom = null;
			const did = `the paths from ${what} were looked for`;
			this.#step({ ...this.#state, paths: { ...paths, what }, did });
			return this.follow(0);
		} catch (error) {
			if (!signal.aborted) {
				this.pathFrom = null;
				this.said = { kind: 'failed', what: 'The paths could not be searched.', error };
			}
			return null;
		} finally {
			if (!signal.aborted) this.searching = null;
		}
	}

	closePaths(): void {
		if (this.paths !== null)
			this.#step({ ...this.#state, paths: null, did: 'the paths were closed' });
	}

	back(): void {
		const was = this.#past.at(-1);
		if (was === undefined) return;
		this.#past = this.#past.slice(0, -1);
		this.#future = [this.#left(), ...this.#future];
		this.#return(was);
	}
	forward(): void {
		const [next, ...rest] = this.#future;
		if (next === undefined) return;
		this.#past = [...this.#past, this.#left()];
		this.#future = rest;
		this.#return(next);
	}
	/** The view as it stands, for it to be gone back to. */
	#left(giveBack = this.standing()): Left {
		return { state: this.#state, path: this.followed, isolated: this.isolated, giveBack };
	}
	#return({ state, path, isolated, giveBack }: Left): void {
		this.#draw(state);
		if (state.paths !== null) this.follow(path);
		this.isolated = isolated;
		giveBack();
	}

	/** The state whose graph is being laid out again for a fit. */
	#fitting: GraphStand | null = null;

	/** The reader asked for a fit: a graph no step has changed is laid out again where its canvas has taken another shape
	 *  since, a step like any other, which a large one takes once it is laid out apart; one grown, or with a node moved, keeps every node where it is. */
	fitAsked(): boolean {
		const { base, expansions, paths, moved, only } = this.#state;
		const changed = expansions.length > 0 || paths !== null || moved.size > 0;
		if (changed || !otherShape(this.#shapes.get(base), this.#shape())) return false;
		// Asked for again while it is laid out: it is on its way.
		if (this.#fitting === this.#state) return true;
		const again = { ...base };
		const step = () => this.#step({ ...untouched(again, 'the graph was laid out again'), only });
		const arranging = this.arrange(again);
		if (arranging === null) step();
		else {
			const was = (this.#fitting = this.#state);
			// What the reader did meanwhile stands.
			void arranging.then(() => {
				if (this.#fitting === was) this.#fitting = null;
				if (this.#state === was) step();
			});
		}
		return true;
	}

	/** Keep the view as it stands, to go back to. */
	#keep(giveBack = this.standing()): void {
		this.#past = [...this.#past, this.#left(giveBack)].slice(-KEPT_STEPS);
		this.#future = [];
	}

	/** Take a step to `next`. What it leaves of the graph no more is neither what it is narrowed to, nor has a place the
	 *  reader gave it when it comes back. */
	#step(next: GraphStand, giveBack = this.standing()): void {
		const { only } = next;
		const held = new Set(visible({ ...next, only: null }).nodes.id);
		this.#keep(giveBack);
		this.#draw({
			...next,
			only: only !== null && held.has(only) ? only : null,
			moved: new Map([...next.moved].filter(([id]) => held.has(id))),
		});
	}

	/** Show another state, whatever was being read or picked for the one before it given up. */
	#draw(next: GraphStand): void {
		this.cancelPicking();
		this.said = null;
		if (next.paths !== this.paths) this.follow(0);
		if (drawAlike(next, this.#state)) this.#state = next;
		else this.#show(next);
	}

	/** How wide the canvas is for its height; undefined where nothing measures it. */
	#shape(): number | undefined {
		const size = this.measure();
		return size && shapeOf(size.width, size.height);
	}

	#show(next: GraphStand): void {
		const { base, expansions, paths, only, moved } = next;
		const another = base !== this.base || !this.#places.has(base);
		const narrowed = only !== null && only !== this.only;
		const was = this.#state;
		const grew = new Set(expansions.filter((e) => !was.expansions.includes(e)).map((e) => e.of));
		// Those a narrowing hid were there already, so they are no news.
		const drawn = this.#whole.laid.idToIdx;
		if (!this.#places.has(base)) {
			const now = this.#shape();
			const arranged = this.#arranged.get(base);
			const { laid, shape } =
				arranged && !otherShape(arranged.shape, now)
					? arranged
					: { laid: layoutGraph(base.nodes, base.edges, now), shape: now };
			this.#shapes.set(base, shape);
			const { id } = base.nodes;
			this.#places.set(
				base,
				placesOf(
					laid,
					id.filter((_, i) => laid.degree[i]! > 0),
				),
			);
			this.#packed.set(
				base,
				placesOf(
					laid,
					id.filter((_, i) => laid.degree[i] === 0),
				),
			);
		}
		const grown = [...expansions, ...(paths ? [paths] : [])].map(({ part }) => part);
		// A node several answers hold stands where the first of them has it.
		const held = [base, ...grown].reverse().flatMap((part) => [...(this.#places.get(part) ?? [])]);
		const part = visible({ ...next, only: null });
		const whole = layoutAround(
			part.nodes,
			part.edges,
			new Map([...held, ...moved]),
			this.#packed.get(base),
		);
		// The step taken now, or the last still part of the graph where another was taken back.
		const by = grown.find((each) => !this.#places.has(each)) ?? grown.at(-1);
		if (by !== undefined) {
			const given = whole.fresh!.map((i) => part.nodes.id[i]!);
			const own = this.#places.get(by) ?? placesOf(whole, by.nodes.id);
			this.#places.set(by, new Map([...own, ...placesOf(whole, given)]));
		}
		this.#whole = { part, laid: whole };
		this.#state = next;
		this.shown = only === null ? part : visible(next);
		const { nodes, edges } = this.shown;
		this.types.meet(nodes.type);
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
}

/** Where `laid` has those of `ids` it holds. */
const placesOf = ({ idToIdx, x, y }: LaidOut, ids: readonly string[]): Map<string, Place> =>
	new Map(
		ids.flatMap((id) => {
			const i = idToIdx.get(id);
			return i === undefined ? [] : [[id, [x[i]!, y[i]!]] as const];
		}),
	);
