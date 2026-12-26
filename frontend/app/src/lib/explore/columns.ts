/**
 * The columns of the Results panel's two tables (a search's hits, and a dataset's documents while it is browsed) and
 * of the Atlas panel's selection, built from the dataset's descriptor.
 */
import { relevanceOf, type Document, type Hit } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { fmtTime } from '#lib/explore/utils.ts';
import { humanize } from '#lib/words.ts';

/** A table column. `render` gives the displayed string. Set `numeric` for
 *  columns that sort/filter on a number — then `sortValue` supplies the raw
 *  comparable value (e.g. seconds, not the `H:MM:SS` label), and the filter
 *  row offers a "min ≥" input instead of a text-contains box. `thumbnail` is
 *  data-less so it's neither sortable nor filterable. */
export type TableColumn = {
	key: string;
	label: string;
	render: (h: Hit) => string;
	/** The hit's field the column shows, where it shows one as it is: what tells a null from an empty text. */
	field?: string;
	numeric?: boolean;
	/** Comparable value for sort/filter; defaults to `render` for string cols.
	 *  Returns null when the hit has no value (sorted/filtered as absent). */
	sortValue?: (h: Hit) => number | null;
};

/** The key of the column showing the dataset's field `field`. A column keyed by a bare name would meet the
 *  columns of the roles a table plays (`thumbnail`, `start`, `duration`, `text`, …) whenever a dataset names a
 *  field like one (the demo films' metadata `duration`), and two columns with one key break the table: the
 *  prefix holds the two sets apart, since no role's key carries it. */
export const fieldColumnKey = (field: string): string => `field:${field}`;

/** A column of the documents table: a document carries fewer fields than a hit. */
export type DocumentColumn = {
	key: string;
	label: string;
	/** The document's field the column shows as it is, where it shows one. */
	field?: string;
	numeric?: boolean;
	get: (d: Document) => string;
};

/** The number a cell holds: a decimal's and a wide integer's come as their digits. */
function asNum(value: unknown): number | null {
	const n = typeof value === 'string' && value !== '' ? Number(value) : value;
	return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Whether a column of `type` is ordered by the number it holds, and stands at the right as numbers do. A length of time
 *  comes as its seconds. */
const isNumeric = (type: string | null): boolean =>
	/^(u?int\d+|halffloat|float|double|decimal.*|duration.*)$/.test(type ?? '');

/** A generic scalar column reading `field` off the row. Numeric sort/filter
 *  is driven by the field's discovered Arrow type, so it behaves like the
 *  underlying value without naming any corpus column here. */
function valueColumn(view: DatasetView, field: string, label: string): TableColumn {
	const numeric = isNumeric(view.typeOf(field));
	const col: TableColumn = {
		key: fieldColumnKey(field),
		label,
		field,
		numeric,
		render: (h) => view.text(h, field) ?? '',
	};
	if (numeric) col.sortValue = (h) => asNum(h[field]);
	return col;
}

/** What an item is called: a column for each field of `titles` that no column named `besides` shows already. */
function titleColumns(
	view: DatasetView,
	titles: readonly string[],
	besides: readonly string[],
): TableColumn[] {
	const fields = new Set(titles.filter((field) => !besides.includes(field)));
	return [...fields].map((field) => valueColumn(view, field, humanize(field)));
}

/** The hits table's column set, from the dataset's descriptor: envelope
 *  columns (play, where its media plays / thumbnail, where it has pictures /
 *  relevance) + the titles + identity key fields + time (start/end) + duration +
 *  declared metadata + body + caption. `play`, `thumbnail` and `text` are rendered
 *  specially in the markup (audio-preview button / image / highlighted HTML); their
 *  `render` output is unused there. */
export function hitColumns(view: DatasetView): TableColumn[] {
	const cols: TableColumn[] = [
		// Per-row audio preview (the shared one-element audioPreview store).
		...(view.isPlayable ? [{ key: 'play', label: 'Play', render: () => '' }] : []),
		...(view.hasPreview ? [{ key: 'thumbnail', label: 'Thumb', render: () => '' }] : []),
		{
			// Mode-agnostic relevance (higher = better); blank for unranked hits.
			key: 'score',
			label: 'Relevance',
			numeric: true,
			sortValue: (h) => relevanceOf(h),
			render: (h) => {
				const r = relevanceOf(h);
				return r != null ? r.toFixed(3) : '';
			},
		},
	];

	// Identity key fields (doc key + any per-row keys) as their own columns.
	for (const field of view.keyFields) cols.push(valueColumn(view, field, humanize(field)));

	// Time span + duration, when the dataset declares a time binding.
	if (view.hasTime) {
		cols.push({
			key: 'start',
			label: 'Start',
			numeric: true,
			sortValue: (h) => view.time(h)?.start ?? null,
			render: (h) => {
				const t = view.time(h);
				return t ? fmtTime(t.start) : '';
			},
		});
		cols.push({
			key: 'end',
			label: 'End',
			numeric: true,
			sortValue: (h) => view.time(h)?.end ?? null,
			render: (h) => {
				const t = view.time(h);
				return t ? fmtTime(t.end) : '';
			},
		});
		cols.push({
			key: 'duration',
			label: 'Length',
			numeric: true,
			sortValue: (h) => view.duration(h),
			render: (h) => {
				const d = view.duration(h);
				return d != null ? fmtTime(d) : '';
			},
		});
	}

	// Declared metadata fields (name / ref / language / … — descriptor-driven).
	const keyFields = new Set(view.keyFields);
	for (const { field, label } of view.metadataFields) {
		if (keyFields.has(field)) continue; // already shown as an identity column
		cols.push(valueColumn(view, field, label));
	}
	cols.push(
		...titleColumns(view, view.titleFields, [
			...keyFields,
			...view.metadataFields.map(({ field }) => field),
		]),
	);

	// Body + caption (rendered specially in the markup, keyed by their role).
	if (view.bodyField)
		cols.push({
			key: 'text',
			label: 'Text',
			field: view.bodyField,
			render: (h) => view.body(h),
		});
	if (view.captionField)
		cols.push({
			key: 'caption',
			label: 'Caption',
			field: view.captionField,
			render: (h) => view.caption(h) ?? '',
		});

	// What an item is called and what it says stand first, beside its picture: the rest is read once they are.
	const first = new Set([...view.titleFields.map(fieldColumnKey), 'text']);
	const drawn = cols.filter((c) => c.key === 'play' || c.key === 'thumbnail');
	const rest = cols.filter((c) => !drawn.includes(c));
	return [
		...drawn,
		...rest.filter((c) => first.has(c.key)),
		...rest.filter((c) => !first.has(c.key)),
	];
}

/** The columns of a table of hits shown until the reader chooses: all but the parts of an item's key that neither name it
 *  nor are a detail of it. Where the dataset names no title, its key is what an item is called by. */
export function standingHitColumns(view: DatasetView): string[] {
	const says = [...view.titleFields, ...view.metadataFields.map(({ field }) => field)];
	const unsaid = view.titleFields.length > 0 ? view.keyFields.filter((f) => !says.includes(f)) : [];
	const only = new Set(unsaid.map(fieldColumnKey));
	return hitColumns(view).flatMap(({ key }) => (only.has(key) ? [] : [key]));
}

/** The columns of `columns` that say anything of `hits`: rows nothing ranked have no relevance to show. */
export function telling(columns: readonly TableColumn[], hits: readonly Hit[]): TableColumn[] {
	const ranked = hits.some((hit) => relevanceOf(hit) != null);
	return columns.filter(({ key }) => ranked || key !== 'score');
}

/** The columns a table of `hits` stands in: those chosen that tell of these hits, or, where none of them does (only the
 *  relevance chosen, and hits nothing ranked), every one offered that does, so no table lists rows that say nothing. */
export function standingIn(
	{ shown, offered }: { shown: readonly TableColumn[]; offered: readonly TableColumn[] },
	hits: readonly Hit[],
): TableColumn[] {
	const chosen = telling(shown, hits);
	return chosen.length > 0 ? chosen : telling(offered, hits);
}

/** The documents table's column set, from the dataset's descriptor: the thumbnail where it has pictures, what each is
 *  called (its key, where the documents' table holds no title), the details that table holds, and the duration where the
 *  dataset declares a time binding. */
export function documentColumns(view: DatasetView): DocumentColumn[] {
	const { declared, tables } = view.descriptor;
	const held = new Set(tables[declared.document?.table ?? '']?.columns.map(({ name }) => name));
	const details = view.metadataFields.filter(({ field }) => held.has(field));
	const titles = view.titleFields.filter((field) => held.has(field));
	return [
		...(view.hasPreview ? [{ key: 'thumbnail', label: 'Thumbnail', get: () => '' }] : []),
		...titleColumns(
			view,
			titles.length > 0 ? titles : [view.docKeyField],
			details.map(({ field }) => field),
		).map(({ render, ...column }) => ({ ...column, get: render })),
		...details.map(({ field, label }) => ({
			key: fieldColumnKey(field),
			label,
			field,
			numeric: isNumeric(view.typeOf(field)),
			get: (d: Document) => view.text(d, field) ?? '',
		})),
		...(view.hasTime
			? [
					{
						key: 'duration',
						label: 'Duration',
						get: (d: Document) => {
							const duration = view.duration(d);
							return duration != null ? fmtTime(duration) : '';
						},
					},
				]
			: []),
	];
}

/** The types a map's points are counted by steps of (`lance_atlas.Distribution`). */
const COUNTED = /^(u?int\d+|halffloat|float|double)$/;

/** The numbers the points of the map `space` can be counted by, each with what it is called: those the description shows
 *  of an item, and how long it lasts, that the map's own table holds. The viewer counts a column of that table alone, by
 *  the same rule (`hit_columns` of its atlas doors); one joined from the documents' table is no column of a point. */
export function numberColumns(view: DatasetView, space: string): { name: string; label: string }[] {
	const { tables } = view.descriptor;
	const held = new Map(
		tables[view.atlasSpace(space)?.table ?? '']?.columns.map((c) => [c.name, c.arrow_type]),
	);
	const declared = [
		...view.metadataFields.map(({ field, label }) => ({ name: field, label })),
		...view.filterFields.map((field) => ({ name: field, label: humanize(field) })),
		{ name: 'duration', label: 'Length' },
	];
	const seen = new Set<string>(view.keyFields);
	return declared.filter(({ name }) => {
		if (seen.has(name) || !COUNTED.test(held.get(name) ?? '')) return false;
		seen.add(name);
		return true;
	});
}
