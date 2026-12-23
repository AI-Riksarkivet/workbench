/**
 * What an answer in Cypher draws: the nodes and relationships its rows name (`drawAnswer`), as a graph of their own with the
 * reader's steps on it, apart from the one the Graph panel holds; the two take their types' colours in one order.
 *
 * What is drawn is the panels' one selection, by the Graph panel's own rule (`#lib/graph/graph-explorer.svelte.ts`): the rows
 * the answer is found in are listed in the Results panel, which the Atlas lights up and a project can be sent.
 */
import { drawAnswer, type Asking, type DrawnAnswer } from '#lib/api/query.api.ts';
import { graphRows } from '#lib/api/graph.api.ts';
import { dockControl } from '#lib/dock/dock-control.svelte.ts';
import { dockRail } from '#lib/dock/dock-rail.svelte.ts';
import { counted } from '#lib/dock/panel-footer.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import {
	graphExplorer,
	graphReads,
	listRowsOf,
	type ListedNodes,
} from '#lib/graph/graph-explorer.svelte.ts';
import { GraphSteps, NO_GRAPH } from '#lib/graph/graph-steps.svelte.ts';
import { failureOf, type Failure } from './failure-words.ts';

/** Whether an answer that names nodes is shown drawn, or as its rows: what the reader chose, for every dataset. */
export const answers = $state({ drawn: true });

/** What the selection an answer makes is called. */
export const ANSWER = 'the query’s answer';

export class Drawing {
	readonly #dataset: string;
	readonly steps: GraphSteps;
	#asking = $state.raw<AbortController | null>(null);
	/** What the answer names, drawn or not; null while none is. */
	answer = $state.raw<DrawnAnswer | null>(null);
	/** Why it could not be drawn. */
	failure = $state.raw<Failure | null>(null);
	/** How long the read of what is drawn took. */
	ms = $state(0);
	/** The node picked last. */
	selected = $state<string | null>(null);
	/** Whether the reader asked for rows from here: a maximized panel lists them beside the drawing only then. */
	listing = $state(false);
	/** Whether the rows listed last as {@link ANSWER} are this one's, and not those of another console's answer. */
	#lists = $state(false);
	/** The nodes whose rows were last listed from here; null for the answer's own. */
	#listedNodes: ListedNodes | null = null;

	constructor(dataset: string) {
		this.#dataset = dataset;
		this.steps = new GraphSteps(
			graphReads(() => dataset),
			graphExplorer.steps.met,
		);
		this.steps.beside = () => {
			const { selected, listing } = this;
			const listed = this.#listedNodes;
			return () => {
				this.selected = selected;
				this.listing = listing;
				if (listed === this.#listedNodes) return;
				this.#listedNodes = listed;
				if (listed !== null) listRowsOf(dataset, listed.ids, listed.what);
				else if (this.answer !== null) this.#list(this.answer);
			};
		};
	}

	get reading(): boolean {
		return this.#asking !== null;
	}

	/** Why the answer read draws nothing; null where it does, or none is read. */
	get nothing(): string | null {
		if (this.answer === null || this.answer.part.nodes.length > 0) return null;
		if (this.answer.passages.length > 0) return 'it names passages alone, which are listed as rows';
		return this.answer.named > 0
			? 'the graph as it was read holds none of the nodes it names'
			: 'it names no node';
	}

	/** Draw what the answer `asking` names, unless it is drawn, and list its rows. */
	async draw(asking: Asking): Promise<void> {
		if (this.reading || this.answer !== null) return;
		const mine = new AbortController();
		const since = performance.now();
		this.#asking = mine;
		this.failure = null;
		const result = await drawAnswer(asking, mine.signal);
		if (this.#asking !== mine) return;
		this.#asking = null;
		this.ms = performance.now() - since;
		if (result.ok) {
			this.answer = result.data;
			this.steps.open(result.data.part);
			this.#list(result.data);
		} else {
			this.failure = failureOf(result);
			this.unlist();
		}
	}

	/** The answer drawn is shown no more. Its rows stay listed until another's are, or {@link unlist}. */
	drop(): void {
		this.#asking?.abort(new DOMException('The answer is shown no more', 'AbortError'));
		this.#asking = null;
		this.answer = null;
		this.failure = null;
		this.selected = null;
		this.listing = false;
		this.#listedNodes = null;
		this.steps.open(NO_GRAPH);
	}

	get #listed(): boolean {
		return (
			this.#lists && explore.mapSelection?.of === 'graph' && explore.mapSelection.what === ANSWER
		);
	}

	/** Whether the rows the reader sees listed are the answer's: beside the drawing in a maximized panel, else in Results. */
	get rowsShown(): boolean {
		const { maximized } = dockControl;
		const seen = maximized === 'query' ? this.listing : dockRail.current?.shown.includes('results');
		return this.#listed && seen === true;
	}

	/** List the rows of the passages the answer names, where it names any, else those its nodes are found in. */
	#list({ part, passages, more }: DrawnAnswer): void {
		const ids = passages.length > 0 ? passages : part.nodes.id;
		if (ids.length === 0) return this.unlist();
		this.#lists = true;
		void explore.showSelection({ of: 'graph', what: ANSWER }, async () => {
			const { rowids, cut } = await graphRows(this.#dataset, ids);
			const past = more > 0 ? [`the answer names ${counted(more, 'passage')} more`] : [];
			return { rowids, cut: [...(cut === null ? [] : [cut]), ...past].join('; ') || null };
		});
	}

	/** The rows of an answer no longer shown are listed no more. */
	unlist(): void {
		if (this.#listed) explore.dismissMapSelection();
		this.#lists = false;
	}

	/** Bring the answer's rows in front of the reader, with the focus: what asks for them is offered no more once they are. */
	showRows(): void {
		if (this.answer === null) return;
		this.#listedNodes = null;
		if (!this.#listed) this.#list(this.answer);
		this.listing = true;
		dockControl.focus(dockControl.maximized === 'query' ? 'query' : 'results');
	}

	/** List the rows `ids` are mentioned in, called `what`. */
	listRows(ids: readonly string[], what: string): void {
		this.#listedNodes = { ids, what };
		listRowsOf(this.#dataset, ids, what);
		this.listing = true;
		if (dockControl.maximized !== 'query') dockControl.reveal('results');
	}

	/** A node picked: where a path waits for its other end it is that, else its rows are listed. */
	async pick(id: string): Promise<void> {
		if (this.steps.pathFrom === null) {
			if (id !== this.selected) this.steps.selecting(id);
			this.selected = id;
			this.listRows([id], this.steps.nameOf(id));
		} else if (await this.steps.pathTo(id)) this.follow(0);
	}

	/** Follow one of the paths found, and list the rows along it. */
	follow(index: number): void {
		const followed = this.steps.follow(index);
		if (followed !== null) this.listRows(followed.route, followed.what);
	}
}
