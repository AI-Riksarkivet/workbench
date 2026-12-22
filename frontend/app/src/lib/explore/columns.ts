/**
 * The columns of the Results panel's two tables (a search's hits, and a dataset's documents while it is browsed) and
 * of the Atlas panel's selection, built from the dataset's descriptor.
 */
import { relevanceOf, type Document, type Hit } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { fmtTime } from '#lib/explore/utils.ts';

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
	get: (d: Document) => string;
};

const asStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const asNum = (v: unknown): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? v : null;

/** A raw identity field name as a column head, in sentence case (drops an `id` word, so `doc_id` → "Doc",
 *  `chunk_id` → "Chunk"). */
function humanize(field: string): string {
	const parts = field.split(/[_\s]+/).filter((p) => p && p.toLowerCase() !== 'id');
	const base = parts.length ? parts.join(' ') : field;
	return base.charAt(0).toUpperCase() + base.slice(1);
}

/** Numeric per the discovered Arrow type — mirrors the backend's column-kind
 *  test so a column sorts/filters the same way `/api/columns` classifies it. */
function isNumericArrow(t: string | null): boolean {
	if (!t) return false;
	return (
		t.startsWith('int') ||
		t.startsWith('uint') ||
		t === 'float' ||
		t === 'double' ||
		t === 'halffloat'
	);
}

/** Discovered Arrow type of a field — the search row table first, then any. */
function arrowTypeOf(view: DatasetView, field: string): string | null {
	const tables = view.descriptor.tables;
	const rowTable = view.descriptor.declared.search?.row_table;
	const ordered =
		rowTable && tables[rowTable]
			? [tables[rowTable], ...Object.values(tables)]
			: Object.values(tables);
	for (const t of ordered) {
		const col = t.columns.find((c) => c.name === field);
		if (col) return col.arrow_type;
	}
	return null;
}

/** A generic scalar column reading `field` off the row. Numeric sort/filter
 *  is driven by the field's discovered Arrow type, so it behaves like the
 *  underlying value without naming any corpus column here. */
function valueColumn(view: DatasetView, field: string, label: string): TableColumn {
	const numeric = isNumericArrow(arrowTypeOf(view, field));
	const col: TableColumn = {
		key: fieldColumnKey(field),
		label,
		field,
		numeric,
		render: (h) => asStr(h[field]) ?? '',
	};
	if (numeric) col.sortValue = (h) => asNum(h[field]);
	return col;
}

/** The hits table's column set, from the dataset's descriptor: envelope
 *  columns (play / thumbnail / relevance) + identity key fields + time
 *  (start/end) + duration + declared metadata + body + caption. `play`,
 *  `thumbnail` and `text` are rendered specially in the markup (audio-preview
 *  button / image / highlighted HTML); their `render` output is unused there. */
export function hitColumns(view: DatasetView): TableColumn[] {
	const cols: TableColumn[] = [
		// Per-row audio preview (the shared one-element audioPreview store).
		{ key: 'play', label: 'Play', render: () => '' },
		{ key: 'thumbnail', label: 'Thumb', render: () => '' },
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

/** The documents table's column set, from the dataset's descriptor: the thumbnail, the declared metadata, and the
 *  duration where the dataset declares a time binding. */
export function documentColumns(view: DatasetView): DocumentColumn[] {
	return [
		{ key: 'thumbnail', label: 'Thumbnail', get: () => '' },
		...view.metadataFields.map(({ field, label }) => ({
			key: fieldColumnKey(field),
			label,
			field,
			get: (d: Document) => {
				const value = d[field];
				return value == null ? '' : String(value);
			},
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
