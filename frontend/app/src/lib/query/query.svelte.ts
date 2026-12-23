/**
 * The Query panel's state, kept across the dock remounting it (moved, maximized, popped out): a console for each language
 * the open dataset is asked in, SQL over its tables and Cypher over the graph its description states. A console holds the
 * query being written with a value for each of its `$names`, the one running, and what the last one answered and draws.
 * They are opened with the dataset's facts (`#lib/dock/open-dataset.ts`). What was written for a dataset is there again when
 * the reader comes back to it while this page lives, and what was run is kept in their browser (`./past.svelte.ts`); a query
 * is in no address.
 */
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import type { DatasetFacts } from '#lib/api/datasets.api.ts';
import {
	askQuery,
	oversized,
	type Asked,
	type Asking,
	type Given,
	type Language,
	type QueryPage,
} from '#lib/api/query.api.ts';
import { CANCELLED } from '#lib/api/read-log.svelte.ts';
import { versionsOf } from '#lib/api/reading.ts';
import { graphGate } from '#lib/explore/pane-capabilities.ts';
import type { Shortcut } from '#lib/shell/shortcuts.svelte.ts';
import { questionsOf } from './cypher-text.ts';
import { answers, Drawing } from './drawing.svelte.ts';
import { failureOf, tooLarge, type Failure } from './failure-words.ts';
import { sameQuery } from './history.ts';
import { past } from './past.svelte.ts';
import type { SavedQuery } from './saved.ts';
import { awaited, nameables, type Askable, type Awaited, type Nameable } from './scope.ts';
import { examples, type Example } from './sql-text.ts';

export const QUERY_KEYS = {
	run: { press: ['Mod+Enter'], does: 'Run the query' },
	names: { press: ['Mod+Space'], does: 'List what may be written next' },
} as const satisfies Record<string, Shortcut>;

export type Outcome = { asked: Asked; ms: number } & (
	| { is: 'answered'; page: QueryPage }
	| { is: 'failed'; failure: Failure }
	| { is: 'cancelled' }
);

/** The query asked now. `turning`: it is another page of the answer shown. */
interface Running {
	asked: Asked;
	since: number;
	turning: boolean;
}

/** A value being given: its type where the reader chose one, else what the query says of it. */
interface Giving {
	type: Given['type'] | null;
	value: string;
}

/** A value the query waits for, as it is given so far. */
export interface Wait extends Awaited {
	value: string;
}

/** What is asked of one dataset in one language. */
export class QueryConsole {
	readonly dataset: string;
	readonly language: Language;
	readonly drawing: Drawing;
	#versions: readonly string[] = [];
	/** What its answers are of: the versions read, and in Cypher the graph they are of. */
	#of = '';
	/** The example it opened with, which another reading of the dataset may word anew. */
	#example = '';
	/** The query of a view applied since, which that leaves as it is. */
	#started = '';
	#asking: AbortController | null = null;

	/** What a query may name here. */
	held = $state.raw<readonly Nameable[]>([]);
	text = $state('');
	/** What the editor keeps of the query while it is on no page (`./code-editor.ts`): where its caret was, and its undo. */
	editing: unknown = null;
	/** Every value given, by its name in lower case, those the query does without for now among them. */
	#given = $state.raw<ReadonlyMap<string, Giving>>(new Map());
	running = $state.raw<Running | null>(null);
	outcome = $state.raw<Outcome | null>(null);
	/** Why the page last asked for did not come; the one before it is still shown. */
	unturned = $state.raw<Failure | null>(null);
	/** The answer shown was of an older reading of the dataset, and went with the one that took its place. */
	outdated = $state(false);

	/** The values what is written waits for, in the order it names them. */
	readonly waits = $derived.by((): Wait[] =>
		awaited(this.text, this.language, this.held).map(({ name, type, node }) => {
			const given = this.#given.get(name.toLowerCase());
			const chosen = given?.type ?? type;
			return {
				name,
				type: chosen,
				value: given?.value ?? '',
				node: chosen === 'text' ? node : null,
			};
		}),
	);
	/** What is written, as it is asked. */
	readonly asked = $derived.by((): Asked => ({
		language: this.language,
		text: this.text,
		parameters: Object.fromEntries(
			this.waits.map(({ name, type, value }) => [name, { type, value }]),
		),
	}));
	/** How that is larger than the viewer takes a query; null where it is not. */
	readonly #large = $derived(oversized(this.asked));
	/** The first of the values it waits for with none yet, where the query can be asked once it has one. */
	readonly lacking = $derived(
		this.#large === null ? (this.waits.find(({ value }) => value === '') ?? null) : null,
	);
	/** What is written is no longer what was asked. */
	readonly edited = $derived(this.outcome !== null && !sameQuery(this.outcome.asked, this.asked));
	/** Why the answer shown names nothing of the graph; null where it does, or none is shown. */
	readonly #unnamed = $derived.by((): string | null => {
		if (this.outcome?.is !== 'answered') return null;
		const { columns, total } = this.outcome.page;
		if (!columns.some(({ graph }) => graph !== null))
			return 'the answer names no node of the graph: return a node itself, as in RETURN a';
		return total === 0 ? 'no row answers the query' : null;
	});

	constructor(dataset: string, language: Language) {
		this.dataset = dataset;
		this.language = language;
		this.drawing = new Drawing(dataset);
	}

	/** Whether the answer shown names anything of the graph, which can be drawn. */
	get drawable(): boolean {
		return this.outcome?.is === 'answered' && this.#unnamed === null;
	}

	/** Why the answer shown cannot be drawn; null where it can, or none is shown. */
	get undrawable(): string | null {
		return this.#unnamed ?? this.drawing.nothing;
	}

	/** Whether what is written is still the example the console opened with. */
	get exemplary(): boolean {
		return this.text === this.#example;
	}

	/** Whether what is written is nothing of the reader's own, but the example or a view's. */
	get untouched(): boolean {
		return this.exemplary || this.text === this.#started;
	}

	/** Whether an answer is shown as the graph it names and not as its rows. */
	get drawn(): boolean {
		return answers.drawn && this.undrawable === null && this.drawing.failure === null;
	}

	/** The page reads the dataset at `versions`, where a query may name what `askable` holds; `example` is what the console
	 *  opens with. An answer of older versions, or of another graph, goes. */
	open(askable: Askable, versions: readonly string[], example: string): void {
		this.held = nameables(this.language, askable);
		if (this.exemplary) this.text = example;
		this.#example = example;
		this.#versions = versions;
		const of = JSON.stringify([versions, this.language === 'cypher' ? askable.graph : null]);
		if (of === this.#of) return;
		this.#of = of;
		const answered = this.outcome?.is === 'answered';
		this.leave();
		this.outdated = answered;
	}

	/** What was answered is shown no more, and a query running is ended: the reader went to another dataset, or this one is
	 *  read anew. */
	leave(): void {
		this.#drop();
		this.outcome = null;
		this.outdated = false;
		this.drawing.drop();
		this.drawing.unlist();
	}

	/** Hold a view's query, which the next view's takes the place of until the reader writes. */
	start({ text, parameters }: Asked): void {
		this.replaced();
		this.#started = text;
		this.text = text;
		this.giveAll(parameters);
	}

	/** Another query takes the whole text's place at once: why the last one had no answer is not said under it. */
	replaced(): void {
		if (this.outcome?.is !== 'answered') this.outcome = null;
	}

	giveAll(parameters: Asked['parameters']): void {
		for (const [name, given] of Object.entries(parameters)) this.give(name, given);
	}

	/** Give `$name` a value, or its type, or both. */
	give(name: string, change: Partial<Giving>): void {
		const key = name.toLowerCase();
		const given = this.#given.get(key) ?? { type: null, value: '' };
		this.#given = new Map(this.#given).set(key, { ...given, ...change });
	}

	/** Stop waiting for the query asked, which has the viewer end it: `why`, where the reader cancelled it. */
	#drop(why?: typeof CANCELLED): void {
		this.#asking?.abort(why);
		this.#asking = null;
		this.running = null;
		this.unturned = null;
	}

	/** Run what is written, unless a query is running or it waits for a value. One larger than the viewer takes is not asked,
	 *  and so is no run: why is shown in its place. */
	async run(): Promise<void> {
		if (this.running !== null || this.text.trim() === '' || this.lacking !== null) return;
		const { asked } = this;
		this.outdated = false;
		if (this.#large !== null)
			return this.#show({ is: 'failed', asked, ms: 0, failure: tooLarge(this.#large) });
		const { result, ms, dropped } = await this.#ask({ asked, answer: null }, 0);
		if (dropped) return;
		this.#end(
			result.ok
				? { is: 'answered', asked, ms, page: result.data }
				: { is: 'failed', asked, ms, failure: failureOf(result) },
		);
	}

	/** Show the page of the answer at `offset`. */
	async turn(offset: number): Promise<void> {
		const shown = this.outcome;
		if (this.running !== null || shown?.is !== 'answered') return;
		const { result, ms, dropped } = await this.#ask(
			{ asked: shown.asked, answer: shown.page.answer },
			offset,
		);
		if (dropped) return;
		if (result.ok) this.outcome = { ...shown, page: result.data, ms };
		else this.unturned = failureOf(result);
	}

	async #ask(query: Pick<Asking, 'asked' | 'answer'>, offset: number) {
		this.unturned = null;
		const asking = new AbortController();
		const since = performance.now();
		this.#asking = asking;
		this.running = { asked: query.asked, since, turning: query.answer !== null };
		const result = await askQuery(this.#askingOf(query), offset, asking.signal);
		const dropped = this.#asking !== asking;
		if (!dropped) {
			this.#asking = null;
			this.running = null;
		}
		return { result, ms: performance.now() - since, dropped };
	}

	#askingOf(query: Pick<Asking, 'asked' | 'answer'>): Asking {
		return { dataset: this.dataset, versions: this.#versions, ...query };
	}

	/** Cancel the query running: the answer shown stays where it was another page that was asked. */
	cancel(): void {
		const { running } = this;
		if (running === null) return;
		this.#drop(CANCELLED);
		if (!running.turning)
			this.#end({
				is: 'cancelled',
				asked: running.asked,
				ms: performance.now() - running.since,
			});
	}

	/** Show how a run ended, and keep it among the past ones. */
	#end(outcome: Outcome): void {
		this.#show(outcome);
		void past.record(this.dataset, {
			asked: outcome.asked,
			at: Date.now(),
			ended: outcome.is,
			ms: outcome.ms,
			rows: outcome.is === 'answered' ? outcome.page.total : null,
		});
	}

	#show(outcome: Outcome): void {
		this.outcome = outcome;
		this.drawing.drop();
		if (answers.drawn && this.drawable) void this.draw();
		else this.drawing.unlist();
	}

	/** Draw what the answer shown names of the graph. */
	async draw(): Promise<void> {
		if (this.outcome?.is !== 'answered' || !this.drawable) return;
		const { asked, page } = this.outcome;
		await this.drawing.draw(this.#askingOf({ asked, answer: page.answer }));
	}
}

type Pair = Readonly<Record<Language, QueryConsole>>;
/** Consoles outlive the page that opens their dataset, and what they derive would go with its effects: they are made
 *  outside those. */
function pairOf(dataset: string): Pair {
	let pair: Pair | undefined;
	$effect.root(() => {
		pair = {
			sql: new QueryConsole(dataset, 'sql'),
			cypher: new QueryConsole(dataset, 'cypher'),
		};
	});
	return pair!;
}

/** The open dataset's consoles, and what the reader chose of the panel for every dataset. */
class Consoles {
	readonly #pairs = new Map<string, Pair>();
	#open = $state.raw<Pair>(pairOf(''));
	#chosen = $state<Language>('sql');
	askable = $state.raw<Askable>({ tables: [], graph: null });
	/** The table of the dataset's items, where its description names one: what the examples in SQL are about. */
	#items = $state.raw<string | null>(null);
	/** Why nothing is asked in Cypher; null where it is. */
	noGraph = $state<string | null>(null);
	/** Whether what a query may name is listed beside the editor. */
	listing = $state(true);

	/** The page reads `facts`' dataset at the versions they name, `view` its description where it has one. */
	open(facts: DatasetFacts, view: DatasetView | null): void {
		this.noGraph = graphGate(view);
		this.askable = {
			tables: Object.values(facts.tables),
			graph: this.noGraph === null ? (view?.graph ?? null) : null,
		};
		this.#items = view?.defaultSearchTable?.row_table ?? null;
		if (facts.id !== this.#open.sql.dataset) {
			for (const left of Object.values(this.#open)) left.leave();
			this.#open = this.#pairs.get(facts.id) ?? pairOf(facts.id);
			this.#pairs.set(facts.id, this.#open);
			void past.open(facts.id);
		}
		for (const opened of Object.values(this.#open))
			opened.open(this.askable, versionsOf(facts), this.examplesIn(opened.language)[0]?.text ?? '');
	}

	get language(): Language {
		return this.noGraph === null ? this.#chosen : 'sql';
	}
	set language(language: Language) {
		this.#chosen = language;
	}

	/** The console in front. */
	get current(): QueryConsole {
		return this.#open[this.language];
	}

	/** Why nothing is asked in `language`; null where it is. */
	refusalOf(language: Language): string | null {
		return language === 'cypher' ? this.noGraph : null;
	}

	/** A view that holds `saved` was applied: the first of them that can be asked is written where the reader has written
	 *  nothing of their own, and its language comes in front where that is so of the one in front too. */
	start(saved: readonly SavedQuery[]): void {
		const first = saved.find(({ asked }) => this.refusalOf(asked.language) === null)?.asked;
		if (first === undefined || !this.#open[first.language].untouched) return;
		if (this.current.untouched) this.language = first.language;
		this.#open[first.language].start(first);
	}

	examplesIn(language: Language): Example[] {
		return language === 'sql'
			? examples(this.askable.tables, this.#items)
			: questionsOf(this.askable.graph, this.askable.tables);
	}
}

export const consoles = new Consoles();
