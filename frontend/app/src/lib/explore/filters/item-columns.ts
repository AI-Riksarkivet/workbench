/**
 * The columns of a described dataset's items as its filters name them: which table they are of, what the description
 * calls each, and which column a group of its map stands in. Pure.
 */
import { channelLabel } from '@workbench/atlas';
import { activeTable, type DatasetView } from '@workbench/explorer-api/descriptor';
import type { Hit } from '@workbench/explorer-api';
import { TOPIC, type RowFilter } from '@workbench/explorer-api/row-filters';

type View = Pick<
	DatasetView,
	'descriptor' | 'searchTable' | 'metadataFields' | 'atlasSpaces' | 'atlasSpace'
>;

/** The table the dataset's items are the rows of, where it declares one. */
export const itemsTable = (view: View, search: string | null): string | null =>
	view.searchTable(search)?.row_table ?? null;

/** The search whose rows `hit` is one of, as the service that answered it names it; one built from a link's key is of the
 *  search the page is on. Null for the dataset's default, so one row is asked for in one way. */
export function searchOf(view: DatasetView, hit: Hit): string | null {
	const name = typeof hit['_table'] === 'string' ? hit['_table'] : activeTable();
	return name === view.searchTable(null)?.name ? null : name;
}

/** The names a filter of the items may stand on: their table's columns, and a topic by its name. */
export const itemColumns = (view: View, table: string): string[] => [
	...(view.descriptor.tables[table]?.columns ?? []).map((c) => c.name),
	TOPIC,
];

type Channel = View['atlasSpaces'][number]['channels'][number];

/** The column a channel's groups stand in: its own, or of its layers the broadest, the last by number (as
 *  `workbench.lancekit.descriptor.AtlasChannel.source` finds it). */
function columnOf(channel: Channel, columns: readonly string[]): string | null {
	if (channel.column !== null) return columns.includes(channel.column) ? channel.column : null;
	const prefix = channel.broadest_prefix;
	if (prefix === null) return null;
	const layers = columns
		.filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
		.sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
	return layers.at(-1) ?? null;
}

/** What the description calls a column of the items' table; undefined where it names it nowhere. */
export function describedAs(view: View, table: string, column: string): string | undefined {
	const field = view.metadataFields.find((m) => m.field === column);
	if (field !== undefined) return field.label;
	const columns = itemColumns(view, table);
	for (const space of view.atlasSpaces) {
		if (space.table !== table) continue;
		const channel = space.channels.find((c) => columnOf(c, columns) === column);
		if (channel !== undefined) return channelLabel(channel.name);
	}
	return undefined;
}

/** What a column of the items is called on the screen: what the description calls it, else its name in words. */
export const columnName = (view: View, table: string | null, column: string): string =>
	(table === null ? undefined : describedAs(view, table, column)) ?? channelLabel(column);

/** The filter that asks for one group of a map (the colouring `by` it stands in, and its name): null where the map is not
 *  of the items' own table, or no column of it holds the group. */
export function groupFilter(
	view: View,
	table: string,
	space: string,
	{ by, label }: { by: string; label: string },
): RowFilter | null {
	const drawn = view.atlasSpace(space);
	if (drawn?.table !== table) return null;
	const channel = drawn.channels.find((c) => c.name === by);
	const column =
		by === 'cluster'
			? drawn.cluster
			: channel === undefined
				? null
				: columnOf(channel, itemColumns(view, table));
	return column === null || label === '' ? null : { column, op: 'eq', value: label };
}
