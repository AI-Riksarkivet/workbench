/**
 * What narrows a search, as pills: each declared filter field with a value, the topic, and the raw SQL, each with what
 * removing it leaves of the search. Drawn as chips in the Results panel's filters and listed in its Filters popover,
 * so the two say and remove the same things.
 */
import type { SearchSpec } from '@workbench/explorer-api';

export interface Pill {
	id: string;
	/** What it filters on: a field's label, "Topic", "SQL". */
	label: string;
	value: string;
	/** The search without it. */
	without: (spec: SearchSpec) => SearchSpec;
}

/** The pills of `spec`, the fields as `view` declares them. */
export function filterPills(
	spec: SearchSpec,
	view: {
		filterFields: readonly string[];
		metadataFields: readonly { field: string; label?: string }[];
	},
): Pill[] {
	const labelFor = (field: string): string =>
		view.metadataFields.find((m) => m.field === field)?.label ?? field;
	const out: Pill[] = [];
	const filters = spec.filters ?? {};
	for (const field of view.filterFields) {
		const value = filters[field];
		if (!value) continue;
		out.push({
			id: `filter:${field}`,
			label: labelFor(field),
			value,
			without: (s) => {
				const rest = { ...s.filters };
				delete rest[field];
				return { ...s, filters: Object.keys(rest).length > 0 ? rest : undefined };
			},
		});
	}
	if (spec.topic)
		out.push({
			id: 'topic',
			label: 'Topic',
			value: spec.topic,
			without: (s) => ({ ...s, topic: undefined }),
		});
	if (spec.where)
		out.push({
			id: 'where',
			label: 'SQL',
			value: spec.where,
			without: (s) => ({ ...s, where: undefined }),
		});
	return out;
}

/** The search with every pill removed. */
export function withoutPills(spec: SearchSpec): SearchSpec {
	return { ...spec, filters: undefined, topic: undefined, where: undefined };
}

/** What narrows a panel's list now, each removable: the search's pills and anything else the panel narrows by (an
 *  atlas selection). */
export interface ActiveFilter {
	id: string;
	/** Its words: "SQL: contains(`collection`, 'Maps')". */
	label: string;
	/** The remove button's name. */
	clear: string;
	onclear: () => void;
}
