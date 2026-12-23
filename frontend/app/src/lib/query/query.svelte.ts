/**
 * The Query panel's state, kept across the dock remounting it (moved, maximized, popped out): the statement being
 * written, the one running, and what the last one answered. It is the open dataset's (`#lib/dock/open-dataset.ts` opens
 * it with the dataset's facts); a statement written for a dataset is there again when the reader comes back to it, while
 * this page lives. The statement is in no address and nothing of it is stored.
 */
import { askQuery, refusalOf, type QueryPage, type SqlPlace } from '#lib/api/query.api.ts';
import type { DatasetFacts } from '#lib/api/datasets.api.ts';
import { versionsOf } from '#lib/api/reading.ts';
import type { Shortcut } from '#lib/shell/shortcuts.svelte.ts';
import { examples, type Example, type QueryTable } from './sql-text.ts';

export const QUERY_KEYS = {
	run: { press: ['Mod+Enter'], does: 'Run the query' },
} as const satisfies Record<string, Shortcut>;

/** Why a query, or a later page of one, has no answer. */
export interface Failure {
	status: number;
	/** The rule or the bound it met, as the viewer names it; null where it named none. */
	reason: string | null;
	detail: string;
	at: SqlPlace | null;
}

export type Outcome =
	| { is: 'answered'; sql: string; page: QueryPage; ms: number }
	| { is: 'failed'; sql: string; failure: Failure; ms: number }
	| { is: 'cancelled'; sql: string; ms: number };

/** The statement asked now. `turning`: it is another page of the answer shown. */
interface Running {
	sql: string;
	since: number;
	turning: boolean;
}

class QueryConsole {
	#dataset: string | null = null;
	#versions: readonly string[] = [];
	#written = new Map<string, string>();
	#asking: AbortController | null = null;

	tables = $state.raw<readonly QueryTable[]>([]);
	/** The table of the dataset's items, where its description names one: what the examples are about. */
	#items = $state.raw<string | null>(null);
	text = $state('');
	/** Whether the tables are listed beside the editor. */
	listing = $state(true);
	running = $state.raw<Running | null>(null);
	outcome = $state.raw<Outcome | null>(null);
	/** Why the page last asked for did not come; the one before it is still shown. */
	unturned = $state.raw<Failure | null>(null);
	/** The answer shown was of older versions of the tables, and went with the Refresh that moved the page on. */
	outdated = $state(false);

	/** The page reads `facts`' dataset, at the versions they name, `items` the table its description says its items are. */
	open(facts: DatasetFacts, items: string | null): void {
		this.#items = items;
		const versions = versionsOf(facts);
		const same = facts.id === this.#dataset;
		if (same && versions.join() === this.#versions.join()) return;
		this.outdated = same && this.outcome?.is === 'answered';
		this.#drop();
		this.outcome = null;
		this.#versions = versions;
		this.tables = Object.values(facts.tables);
		if (same) return;
		if (this.#dataset !== null) this.#written.set(this.#dataset, this.text);
		this.#dataset = facts.id;
		this.text = this.#written.get(facts.id) ?? this.examples[0]?.sql ?? '';
	}

	get dataset(): string {
		return this.#dataset ?? '';
	}

	get examples(): Example[] {
		return examples(this.tables, this.#items);
	}

	/** Stop waiting for the statement asked, which has the viewer end it. */
	#drop(): void {
		this.#asking?.abort(new DOMException('The query was cancelled', 'AbortError'));
		this.#asking = null;
		this.running = null;
		this.unturned = null;
	}

	/** Run what is written, unless a statement is running. */
	async run(): Promise<void> {
		const sql = this.text;
		if (this.running !== null || sql.trim() === '') return;
		this.outdated = false;
		const { result, ms, dropped } = await this.#ask(sql, false);
		if (dropped) return;
		this.outcome = result.ok
			? { is: 'answered', sql, page: result.data, ms }
			: { is: 'failed', sql, failure: failureOf(result), ms };
	}

	/** Show the page of the answer at `offset`. */
	async turn(offset: number): Promise<void> {
		const shown = this.outcome;
		if (this.running !== null || shown?.is !== 'answered') return;
		const { result, ms, dropped } = await this.#ask(shown.sql, true, {
			offset,
			answer: shown.page.answer,
		});
		if (dropped) return;
		if (result.ok) this.outcome = { ...shown, page: result.data, ms };
		else this.unturned = failureOf(result);
	}

	async #ask(sql: string, turning: boolean, page: { offset?: number; answer?: string } = {}) {
		this.unturned = null;
		const asking = new AbortController();
		const since = performance.now();
		this.#asking = asking;
		this.running = { sql, since, turning };
		const result = await askQuery(
			{ dataset: this.dataset, versions: this.#versions, sql, ...page },
			asking.signal,
		);
		const dropped = this.#asking !== asking;
		if (!dropped) {
			this.#asking = null;
			this.running = null;
		}
		return { result, ms: performance.now() - since, dropped };
	}

	/** Cancel the statement running: the answer shown stays where it was another page that was asked. */
	cancel(): void {
		const running = this.running;
		if (running === null) return;
		this.#drop();
		if (!running.turning)
			this.outcome = {
				is: 'cancelled',
				sql: running.sql,
				ms: performance.now() - running.since,
			};
	}
}

function failureOf(result: {
	status: number;
	detail: string;
	extensions?: Record<string, unknown>;
}): Failure {
	return { status: result.status, detail: result.detail, ...refusalOf(result.extensions) };
}

export const queryConsole = new QueryConsole();
