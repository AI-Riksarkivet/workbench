/**
 * The plain table a dataset with no workbench descriptor is shown as: which of its tables is in view, the
 * page asked of it (offset, sort, filters, a text search, a similar-rows ranking, or the rows a node names), the row
 * opened, and the person's set-ups of its Atlas, Graph and Tree (`./setup.ts`). The dock's panels read and
 * write it here, not in component state, since the dock remounts a panel whenever it is moved, maximized
 * or popped out (`#lib/dock/Dock.svelte`'s panel rule).
 *
 * A set-up belongs to the table in view: choosing another table starts it unset. The node picked in the
 * Graph or drilled in the Tree lists, in the Rows panel, the rows the viewer counted for it: the panel asks
 * the node's own door by the node's key and the set-up it was drawn from (`#lib/api/derived.api.ts`'s
 * `nodeRows`), never a name search, so the rows listed are the rows the node's count counted.
 */
import { AtlasState } from '@workbench/atlas';
import type { DatasetFacts, RowsQuery, TableInfo } from '#lib/api/datasets.api.ts';
import type { NodePick } from '#lib/api/derived.api.ts';
import type { LinkedNode } from '#lib/dock/link.ts';
import { isRemade } from '#lib/dock/status.ts';
import type { AtlasSetup, GraphSetup, TreeSetup } from '#lib/api/setups.ts';
import type { SetupPanel, Setups } from './setup.ts';
import type { TableAt } from '#lib/api/reading.ts';
import { refusedWords, withoutRefused } from '#lib/explore/filters/filters.ts';
import { failureText, refusedFilter } from '#lib/failure.ts';
import type { RowFilter } from '@workbench/explorer-api/row-filters';

const PAGE_ROWS = 50;
/** The most nodes one listing of rows names, as the viewer bounds it. */
const MOST_KEYS = 100;

const FIRST_PAGE: RowsQuery = {
	offset: 0,
	limit: PAGE_ROWS,
	sort: null,
	order: 'asc',
	q: null,
	near: null,
	filters: [],
};

/** The node `node` names in `setups`' graph or tree, or null when that panel is not set up. */
function nodePick(setups: Setups, node: LinkedNode): NodePick | null {
	if (node.of === 'graph')
		return setups.graph ? { of: 'graph', key: node.id, setup: setups.graph } : null;
	return setups.tree ? { of: 'tree', key: node.id, setup: setups.tree } : null;
}

/** A node's name read from its key alone, for a node a view or a link restores before its panel is drawn: a
 *  graph key's value, a tree key's last level or id. */
function keyName(of: 'graph' | 'tree', key: string): string {
	if (of === 'graph') return key.slice(2);
	try {
		const parsed: unknown = JSON.parse(key);
		if (typeof parsed === 'object' && parsed !== null) {
			if ('path' in parsed && Array.isArray(parsed.path)) return String(parsed.path.at(-1) ?? key);
			if ('id' in parsed && typeof parsed.id === 'string') return parsed.id.slice(2);
		}
	} catch {
		// A key no tree door answered with: shown as it is.
	}
	return key;
}

const CLOSED: Record<SetupPanel, boolean> = { atlas: false, graph: false, tree: false };

class PlainTable {
	/** What the reader did to the map set up: kept across the dock remounting its panel, and started afresh by the map
	 *  itself for another set-up, whose points have another name. */
	readonly map = new AtlasState();
	facts = $state.raw<DatasetFacts | null>(null);
	table = $state<string | null>(null);
	rows = $state<RowsQuery>({ ...FIRST_PAGE });
	/** The row open in the Row panel, with the table version its page was read at. */
	opened = $state.raw<({ table: string; rowid: number; qualified: string } & TableAt) | null>(null);
	/** The person's set-ups of the table in view. */
	setups = $state.raw<Setups>({});
	/** The panels whose set-up form is open over what they draw. */
	editing = $state.raw<Record<SetupPanel, boolean>>(CLOSED);
	/** How the reader has the table in view drawn: the columns hidden, the widths dragged, and whether text wraps. It is
	 *  this page life's and the table's, never part of a view or a link. */
	hidden = $state.raw<readonly string[]>([]);
	widths = $state.raw<Readonly<Record<string, number>>>({});
	wrap = $state(false);
	/** The node whose rows the Rows panel lists, the set-up it was drawn from, and the name it is shown by; and, of several
	 *  of the graph's nodes, the one whose detail stays open beside it (`open`). */
	node = $state.raw<(NodePick & { name: string; open?: string }) | null>(null);

	/** Show `facts`' dataset afresh: `table` (or its first), the first page, no row open, nothing set up; the same
	 *  `keep`: the status bar's Refresh of the same dataset, which keeps what the reader had (`#keep`). Answers what of it
	 *  was let go because a row's place is not known any more, as a sentence; null where nothing was. */
	open(
		facts: DatasetFacts,
		table: string | null = null,
		{ keep = false }: { keep?: boolean } = {},
	): string | null {
		const kept = keep ? this.#keep(facts, table) : null;
		if (kept !== null) return kept.lost;
		this.facts = facts;
		const tables = Object.keys(facts.tables).sort();
		this.table = table !== null && tables.includes(table) ? table : (tables[0] ?? null);
		this.missing = table !== null && !tables.includes(table) ? table : null;
		this.rows = { ...FIRST_PAGE };
		this.opened = null;
		this.setups = {};
		this.editing = CLOSED;
		this.node = null;
		this.leftOut = [];
		this.#undraw();
		return null;
	}

	#undraw(): void {
		this.hidden = [];
		this.widths = {};
	}

	/** The status bar's Refresh read the same dataset again (`#lib/api/reading.ts` says so; never inferred): the
	 *  page as the reader left it is kept (the page asked, its sort, search or ranking, the row open, the set-ups and the
	 *  node), read at the newer versions, unless its tables are no longer the same (null). The row open, and the
	 *  one whose similar rows are listed, are asked for again by their Lance row id at the table's other version, which
	 *  answers that it is gone where the write removed it; in a table whose ids a write changes, or one made again, the id
	 *  would name no row, or another, so both are let go and said (`lost`). */
	#keep(facts: DatasetFacts, table: string | null): { lost: string | null } | null {
		const held = this.facts;
		if (held === null || held.id !== facts.id || held.stamped !== facts.stamped) return null;
		const names = (of: DatasetFacts): string => Object.keys(of.tables).sort().join('\n');
		if (names(held) !== names(facts) || (table !== null && table !== this.table)) return null;
		this.facts = facts;
		/** `name`'s table where a row id of it still names the row it did. */
		const still = (name: string): TableInfo | null => {
			const [was, now] = [held.tables[name], facts.tables[name]];
			if (was === undefined || now === undefined) return null;
			const same = was.version === now.version && was.committed_at === now.committed_at;
			return same || (now.stable_row_ids && !isRemade(now, was)) ? now : null;
		};
		const { opened, rows } = this;
		const at = opened === null ? null : still(opened.table);
		if (opened !== null)
			this.opened = at && { ...opened, version: at.version, committed_at: at.committed_at };
		const ranked = rows.near !== null && this.table !== null && still(this.table) === null;
		if (ranked) this.rows = { ...rows, ...FIRST_PAGE, filters: rows.filters };
		if (opened !== null && at === null)
			return {
				lost: `${opened.table} was written again, and the row that was open may have moved. Open it again from Rows.`,
			};
		return {
			lost: ranked
				? `${this.table} was written again, and the row these were similar to may have moved.`
				: null,
		};
	}

	/** A table a view or a link named that this dataset does not hold; shown, never waited for. */
	missing = $state<string | null>(null);

	/** Show `table`'s rows, nothing set up; a table the dataset does not hold is reported and not chosen.
	 *  Returns whether it was chosen. */
	choose(table: string): boolean {
		if (this.facts !== null && !(table in this.facts.tables)) {
			this.missing = table;
			return false;
		}
		this.missing = null;
		this.table = table;
		this.rows = { ...FIRST_PAGE };
		this.opened = null;
		this.setups = {};
		this.editing = CLOSED;
		this.node = null;
		this.#undraw();
		return true;
	}

	/** Search the rows, or with no words list them unsearched; the filters stay, and narrow the search. */
	search(q: string): void {
		this.node = null;
		this.rows = { ...FIRST_PAGE, filters: this.rows.filters, q: q.trim() || null };
	}

	similarTo(rowid: number): void {
		this.node = null;
		this.rows = { ...FIRST_PAGE, filters: this.rows.filters, near: rowid };
	}

	/** Narrow the rows by `filters` instead of those in force, from the first page, the search, ranking or sort kept. A
	 *  node's rows are its door's own, which takes no filter: a filter lists the table's rows again. */
	filterBy(filters: readonly RowFilter[]): void {
		this.node = null;
		this.rows = { ...this.rows, offset: 0, filters };
	}

	/** Why each filter asked for that is not in force is not, until the reader dismisses it. */
	leftOut = $state.raw<readonly string[]>([]);
	/** Let go of the filter that a read was refused for (`failure`), and say so: whatever read asked for it, once. */
	letGoOfRefused(failure: unknown): void {
		const refused = refusedFilter(failure);
		const left = refused === null ? null : withoutRefused(this.rows.filters, refused);
		if (refused === null || left === null) return;
		this.leftOut = [...this.leftOut, refusedWords(refused.column, failureText(failure))];
		this.filterBy(left);
	}

	/** Sort by `column`: ascending first, then descending, then the table's own order. A node's rows keep the
	 *  table's order, so its Rows panel offers no sort. */
	sortBy(column: string): void {
		const { sort, order } = this.rows;
		const next =
			sort !== column
				? { sort: column, order: 'asc' as const }
				: order === 'asc'
					? { sort: column, order: 'desc' as const }
					: { sort: null, order: 'asc' as const };
		this.rows = { ...FIRST_PAGE, filters: this.rows.filters, ...next };
	}

	/** Sort by `column` in `order`, as a column's menu asks. */
	sort(column: string, order: 'asc' | 'desc'): void {
		this.rows = { ...FIRST_PAGE, filters: this.rows.filters, sort: column, order };
	}

	/** In the table's own order, the filters kept. */
	unsort(): void {
		this.rows = { ...FIRST_PAGE, filters: this.rows.filters };
	}

	/** Back to the whole table in its own order: every search, ranking, filter and node dropped. */
	reset(): void {
		this.node = null;
		this.rows = { ...FIRST_PAGE };
	}

	toggleColumn(name: string): void {
		this.hidden = this.hidden.includes(name)
			? this.hidden.filter((held) => held !== name)
			: [...this.hidden, name];
	}

	/** Draw the column `name` `width` pixels wide, or as wide as it needs with null. */
	setWidth(name: string, width: number | null): void {
		const { [name]: _, ...rest } = this.widths;
		this.widths = width === null ? rest : { ...rest, [name]: width };
	}

	turn(offset: number): void {
		this.rows = { ...this.rows, offset: Math.max(0, offset) };
	}

	/** Apply a panel's confirmed set-up: its form closes, and a node its old set-up filtered by is dropped. */
	setUp(panel: SetupPanel, setup: AtlasSetup | GraphSetup | TreeSetup): void {
		this.setups = { ...this.setups, [panel]: setup };
		this.editing = { ...this.editing, [panel]: false };
		if (this.node?.of === panel) this.reset();
	}

	/** Take a view's or a link's set-ups, the node it listed the rows of, and its filters, as they were saved. */
	restore(setups: Setups, node: LinkedNode | null, filters: readonly RowFilter[]): void {
		this.setups = setups;
		this.editing = CLOSED;
		if (node !== null) this.pickNode(node.of, node.id, keyName(node.of, node.id));
		else if (this.node !== null) this.reset();
		if (this.node === null && JSON.stringify(filters) !== JSON.stringify(this.rows.filters))
			this.filterBy(filters);
	}

	edit(panel: SetupPanel, open = true): void {
		this.editing = { ...this.editing, [panel]: open };
	}

	/** The node open in the graph or the tree, which a link or a saved view names for its rows to be listed again: with the
	 *  rows of several listed, which no address names, the one whose detail stays open. */
	get linked(): LinkedNode | null {
		const { node } = this;
		if (node === null) return null;
		const id = node.of === 'graph' && node.with !== undefined ? node.open : node.key;
		return id === undefined ? null : { of: node.of, id };
	}

	/** List the rows naming any of the graph's nodes `keys` in the Rows panel, called `name`: a path's, or those one node is
	 *  linked to. The detail open stays open. */
	pickNodes(keys: readonly string[], name: string): void {
		const [key, ...rest] = keys.slice(0, MOST_KEYS);
		const pick = key === undefined ? null : nodePick(this.setups, { of: 'graph', id: key });
		if (pick?.of !== 'graph') return;
		const listed =
			keys.length > MOST_KEYS
				? `the first ${MOST_KEYS} of the ${keys.length} nodes of ${name}`
				: name;
		const open = this.linked?.of === 'graph' ? this.linked.id : undefined;
		this.node = { ...pick, with: rest, name: listed, open };
		this.rows = { ...FIRST_PAGE };
	}

	/** List the rows the node keyed `id` stands for in the Rows panel, in its panel's set-up. */
	pickNode(of: 'graph' | 'tree', id: string, name: string): void {
		const pick = nodePick(this.setups, { of, id });
		if (pick === null) return;
		this.node = { ...pick, name };
		this.rows = { ...FIRST_PAGE };
	}
}

export const plain = new PlainTable();
