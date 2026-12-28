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
import { counted } from '#lib/words.ts';
import { selectionCut } from '#lib/dock/panel-footer.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import { graphExplorer, graphSource, listRowsOf } from '#lib/graph/graph-explorer.svelte.ts';
import { GraphState, NO_GRAPH, type Named } from '@workbench/graph';
import { failureOf, type Failure } from './failure-words.ts';

/** Whether an answer that names nodes is shown drawn, or as its rows: what the reader chose, for every dataset. */
export const answers = $state({ drawn: true });

/** What the selection an answer makes is called. */
export const ANSWER = 'the query’s answer';

export class Drawing {
	readonly #dataset: string;
	readonly steps: GraphState;
	#asking = $state.raw<AbortController | null>(null);
	/** What the answer names, drawn or not; null while none is. */
	answer = $state.raw<DrawnAnswer | null>(null);
	/** Why it could not be drawn. */
	failure = $state.raw<Failure | null>(null);
	/** How long the read of what is drawn took. */
	ms = $state(0);
	/** Whether the reader asked for rows from here: a maximized panel lists them beside the drawing only then. */
	listing = $state(false);
	/** Whether the rows listed last as {@link ANSWER} are this one's, and not those of another console's answer. */
	#lists = $state(false);
	/** The nodes whose rows were last listed from here, or the answer's own; null once the reader cleared them. */
	#listedNodes: Named | typeof ANSWER | null = ANSWER;

	constructor(dataset: string) {
		this.#dataset = dataset;
		this.steps = new GraphState(
			graphSource(() => dataset),
			graphExplorer.steps.types,
		);
		this.steps.beside = () => {
			const { listing } = this;
			const listed = this.#listedNodes;
			return () => {
				this.listing = listing;
				if (listed === this.#listedNodes) return;
				this.#listedNodes = listed;
				if (listed === null) {
					if (explore.mapSelection?.of === 'graph') explore.dismissMapSelection();
				} else if (listed !== ANSWER) this.#listNodes(dataset, listed);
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
		const ms = performance.now() - since;
		if (result.ok && this.#asking === mine) await this.steps.arrange(result.data.part);
		if (this.#asking !== mine) return;
		this.#asking = null;
		this.ms = ms;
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
		this.steps.selected = null;
		this.listing = false;
		this.#listedNodes = ANSWER;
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
		void explore.showSelection({ of: 'graph', what: ANSWER }, async (signal) => {
			const { rowids, cut } = await graphRows(this.#dataset, ids, signal);
			const past = more > 0 ? [`the answer names ${counted(more, 'passage')} more`] : [];
			const missed = [...(cut === null ? [] : [cut]), ...past].join('; ');
			return { rowids, cut: selectionCut(missed || null) };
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
		this.#listedNodes = ANSWER;
		if (!this.#listed) this.#list(this.answer);
		this.listing = true;
		dockControl.focus(dockControl.maximized === 'query' ? 'query' : 'results');
	}

	#listNodes(dataset: string, { ids, what }: Named): void {
		listRowsOf(dataset, ids, what, () => {
			this.steps.selected = null;
			this.#listedNodes = null;
		});
	}

	/** List the rows `ids` are mentioned in, called `what`. */
	listRows(ids: readonly string[], what: string): void {
		this.#listedNodes = { ids, what };
		this.#listNodes(this.#dataset, { ids, what });
		this.listing = true;
		if (dockControl.maximized !== 'query') dockControl.reveal('results');
	}
}
