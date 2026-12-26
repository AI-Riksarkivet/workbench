/**
 * One publish's labels of the item shown, read once from the viewer's answer into what each surface draws: the rows, a
 * film's tracks and the shapes pinned to a frame, a recording's regions, the lines of text with their spans, and the
 * links between shapes. Which publish is which is told by more than colour: the first is drawn filled, the second as an
 * outline, a hollow span or a dashed line, and named wherever both are drawn. Pure.
 */
import { Vector } from 'apache-arrow';
import {
	canonicalShapeType,
	MARKS_OF,
	shapeTypeLabel,
	type MediaKind,
} from '@workbench/labeling/shape-types';
import type { GoneLabels, ItemLabels, Publish } from '#lib/api/labels.api.ts';
import type { People } from '#lib/api/projects.types.ts';
import { inWords } from '#lib/dataset-label.ts';
import { formatDateTime } from '#lib/dates.ts';
import { counted } from '#lib/dock/panel-footer.ts';
import type { LinkEdge } from '#lib/gpu/labels/link-path.ts';
import { RowProjection, type AnnoRow } from '#lib/labels/annotation-rows.ts';
import { pathText } from '#lib/labels/class-tree.ts';
import { pointLength, pointSlice } from '#lib/labels/codepoints.ts';
import { inOrder, type OrderedRegions } from '#lib/labels/regions.ts';
import { spansOf, textLines, type SpanMark, type TextLine } from '#lib/labels/spans.ts';
import { pinnedRows, trackRows, tracksFrom, type Track } from '#lib/labels/tracks.ts';
import { secondsOf, type TimeBase } from '#lib/media/time/time-base.ts';
import { formatClockRange, formatClockTo } from '#lib/media/time/timeline.ts';

/** The rows a whole-item label is, which has no place on the item. */
const isWhole = (row: Pick<AnnoRow, 'shape'>): boolean => row.shape === 'tag';

export interface DrawnLabels extends Pick<
	ItemLabels,
	'table' | 'cut' | 'shortened' | 'otherVersions' | 'madeAgain'
> {
	publish: Publish;
	/** What the publish is called beside the other one shown: its project, with its date where both are of one. */
	name: string;
	/** Whether it is the second of two, drawn as outlines. */
	outlined: boolean;
	/** The names of who worked on the project, where the annotator tells the reader them. */
	people: People;
	/** Each class's colour, as the publish's own project draws it: two publishes may each have a class of one name. */
	colours: ReadonlyMap<string, string>;
	rows: readonly AnnoRow[];
	/** What a film's or a recording's times are counted in: the first timed row's, as every row of an item is. */
	base: TimeBase | null;
	tracks: readonly Track[];
	pinned: ReadonlyMap<number, number>;
	regions: OrderedRegions;
	links: readonly LinkEdge[];
	/** The item's own text as it was labelled, where a label is made in it; and the other lines of text. */
	document: TextLine | null;
	lines: readonly TextLine[];
}

const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

/** What to call `publish` wherever it is named: its project's short name in words, as a dataset's name is said. */
export const publishName = (publish: Pick<Publish, 'project' | 'project_id'>): string =>
	publish.project === null ? publish.project_id : inWords(publish.project);

/** What tells `publish` from `other`, shown beside it. */
export function nameBeside(publish: Publish, other: Publish | null): string {
	const name = publishName(publish);
	return other !== null && publishName(other) === name && publish.published_at !== null
		? `${name}, ${formatDateTime(publish.published_at)}`
		: name;
}

export function drawnLabels(
	publish: Publish,
	labels: ItemLabels,
	{ name, outlined, people }: Pick<DrawnLabels, 'name' | 'outlined' | 'people'>,
	coloursOf: (met: readonly string[]) => ReadonlyMap<string, string>,
): DrawnLabels {
	const { table } = labels;
	const read = RowProjection.of(table, null).all(new Map());
	const base = read.find((r) => r.timeBase !== null)?.timeBase ?? null;
	// Every time in the item's one base; a row in another (a migrated one) is put in it.
	const rows =
		base !== null &&
		read.some(
			(r) => r.timeBase !== null && (r.timeBase.num !== base.num || r.timeBase.den !== base.den),
		)
			? RowProjection.of(table, base).all(new Map())
			: read;
	const [xs, ys, widths, heights] = (['x', 'y', 'width', 'height'] as const).map((column) =>
		table.getChild(column),
	);
	const tracks = tracksFrom(
		trackRows(rows, (i) => ({
			x: num(xs?.get(i)),
			y: num(ys?.get(i)),
			width: num(widths?.get(i)),
			height: num(heights?.get(i)),
		})),
	);
	const all = textLines(rows);
	const document = all.find((line) => rows[line.index]?.source === 'dataset') ?? null;
	return {
		table,
		cut: labels.cut,
		shortened: labels.shortened,
		otherVersions: labels.otherVersions,
		madeAgain: labels.madeAgain,
		publish,
		name,
		outlined,
		people,
		colours: coloursOf(rows.map((row) => row.label)),
		rows,
		base,
		tracks,
		pinned: pinnedRows(rows, tracks),
		regions: inOrder(
			rows
				.filter((r) => r.shape === 'segment' && r.tStart !== null && r.tEnd !== null)
				.map((r) => ({
					index: r.index,
					start: base ? secondsOf(r.tStart!, base) : 0,
					end: base ? secondsOf(r.tEnd!, base) : 0,
				})),
		),
		links: linksOf(table, rows),
		document,
		lines: all.filter((line) => line !== document),
	};
}

/** Each link between two rows that are here, as the layer draws it: by their places in the table. */
function linksOf(table: ItemLabels['table'], rows: readonly AnnoRow[]): LinkEdge[] {
	const column = table.getChild('links');
	if (column === null) return [];
	const at = new Map(rows.map((r) => [r.id, r.index]));
	const out: LinkEdge[] = [];
	for (const row of rows) {
		const text: unknown = column.get(row.index);
		if (typeof text !== 'string' || text === '' || text === '[]') continue;
		for (const link of JSON.parse(text) as { to_shape?: string }[]) {
			const to = at.get(link.to_shape ?? '');
			if (to !== undefined) out.push({ from: row.index, to });
		}
	}
	return out;
}

/** The spans of `line` in `drawn`. */
export const marksOn = (drawn: DrawnLabels, line: TextLine): SpanMark[] =>
	spansOf(drawn.rows, line.id, pointLength(line.text));

/** The words a label is of: a span's own, else the text it holds; the item's whole text is no label's words. */
export function wordsOf(drawn: DrawnLabels, row: AnnoRow): string {
	if (row.parentId === '' || row.charStart === null || row.charEnd === null) return row.text;
	const parent = [drawn.document, ...drawn.lines].find((line) => line?.id === row.parentId);
	return parent ? pointSlice(parent.text, row.charStart, row.charEnd) : row.text;
}

/** The classes a label's own stands under, from the top; empty where it stands under none. */
export function classesOver(drawn: Pick<DrawnLabels, 'table'>, row: AnnoRow): string {
	const path: unknown = drawn.table.getChild('label_path')?.get(row.index);
	return path instanceof Vector ? pathText((path.toArray() as string[]).slice(0, -1)) : '';
}

/** A label's own fields, each a name and its value. */
export function fieldsOf(row: Pick<AnnoRow, 'metadata'>): [name: string, value: string][] {
	try {
		return Object.entries(JSON.parse(row.metadata || '{}') as Record<string, unknown>)
			.filter(([, value]) => value !== null && value !== '')
			.map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]);
	} catch {
		return [];
	}
}

/** Who a label's work was accepted by and when, as its publish says. */
export function acceptedOf(
	drawn: DrawnLabels,
	row: AnnoRow,
): { by: string | null; at: string | null; byModel: boolean } {
	const cell = (column: string): unknown => drawn.table.getChild(column)?.get(row.index);
	const named = (column: string): string | null => {
		const value = cell(column);
		return typeof value === 'string' && value !== '' ? value : null;
	};
	const reviewed = named('reviewed_by');
	const byModel = reviewed === null && row.autoAccepted;
	const at = cell(reviewed !== null ? 'reviewed_at' : 'annotated_at');
	return {
		by: byModel ? null : (reviewed ?? (row.reviewer || named('annotated_by'))),
		at: typeof at === 'number' ? formatDateTime(at) : null,
		byModel,
	};
}

/** What a reader lists of a publish on an item of `media`: what such an item can show (a recording has no picture to
 *  draw a box on, and a page no time), a whole object once, whatever frames it is marked on, never the row that only
 *  holds the item's own text. In the order the reader meets them: what is of the whole item, then by time, then
 *  down the page. */
export interface ListedLabel {
	key: string;
	row: AnnoRow;
	track: Track | null;
}

export function listedLabels(drawn: DrawnLabels, media: MediaKind): ListedLabel[] {
	const marks = MARKS_OF[media];
	const shows = (row: AnnoRow | undefined): boolean => {
		const shape = canonicalShapeType(row?.shape);
		return shape !== null && marks.includes(shape);
	};
	const rowOf = new Map(drawn.rows.map((row) => [row.id, row]));
	const trackOf = new Map<number, Track>();
	for (const track of drawn.tracks) for (const kf of track.keyframes) trackOf.set(kf.index, track);
	const out: ListedLabel[] = [];
	for (const row of drawn.rows) {
		if (row.index === drawn.document?.index && row.label === '') continue;
		// A span is seen in the words it is of.
		if (!shows(row) || (row.parentId !== '' && !shows(rowOf.get(row.parentId)))) continue;
		const track = trackOf.get(row.index) ?? null;
		if (track !== null && track.keyframes[0]?.index !== row.index) continue;
		out.push({ key: `${drawn.publish.table}:${row.index}`, row, track });
	}
	const at = (r: AnnoRow): [number, number, number] => [
		isWhole(r) ? 0 : 1,
		r.tStart ?? r.charStart ?? 0,
		r.y ?? 0,
	];
	return out.toSorted((a, b) => {
		const [p, q] = [at(a.row), at(b.row)];
		return p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || a.row.index - b.row.index;
	});
}

/** What a label is called: its class, else what kind of mark it is. */
export const nameOf = (row: Pick<AnnoRow, 'label' | 'shape'>): string =>
	row.label || shapeTypeLabel(row.shape);

/** Where a label is on its recording's or film's clock, in seconds: a track from its first mark to its last. */
export function timeOf(
	drawn: Pick<DrawnLabels, 'base'>,
	{ row, track }: Pick<ListedLabel, 'row' | 'track'>,
): { start: number; end: number } | null {
	if (drawn.base === null || row.tStart === null) return null;
	const from = track?.from ?? row.tStart;
	return {
		start: secondsOf(from, drawn.base),
		end: secondsOf(track?.to ?? row.tEnd ?? from, drawn.base),
	};
}

/** That time in words. */
export function timeText(
	drawn: Pick<DrawnLabels, 'base'>,
	label: Pick<ListedLabel, 'row' | 'track'>,
): string {
	const time = timeOf(drawn, label);
	if (time === null || drawn.base === null) return '';
	const unit = drawn.base.num / drawn.base.den;
	return time.end > time.start
		? formatClockRange(time.start, time.end, unit, 1)
		: formatClockTo(time.start, 2);
}

/** What the reader is told of a publish's labels on an item, beside the labels: what a bound left out, and that their
 *  table's rows were made anew since. */
export function notesOf(drawn: Pick<DrawnLabels, 'cut' | 'shortened' | 'madeAgain'>): string[] {
	return [
		drawn.cut === null ? null : `Not every label is shown: ${drawn.cut}.`,
		drawn.shortened === 0
			? null
			: `${counted(drawn.shortened, 'label')} held a text, a shape or fields too long to show whole.`,
		drawn.madeAgain
			? 'These labels were made before the item’s table was made again, and may not fit the item as it is now.'
			: null,
	].filter((note) => note !== null);
}

/** Which other version of the data an item's labels were made on, or null: common, and seldom of any matter, so it is
 *  said in the opened list and marked in a word beside the count. */
export function madeOn({
	otherVersions: versions,
	madeAgain,
}: Pick<DrawnLabels, 'otherVersions' | 'madeAgain'>): string | null {
	if (madeAgain || versions.length === 0) return null;
	return `Made on ${versions.length === 1 ? 'version' : 'versions'} ${versions.join(', ')} of the data; the page shows another.`;
}

/** The label a pointer is on, by its publish's table and its row there. */
export function labelAt(
	all: readonly DrawnLabels[],
	{ table, row }: { table: string; row: number },
): { drawn: DrawnLabels; label: Pick<ListedLabel, 'row' | 'track'> } | null {
	const drawn = all.find((one) => one.publish.table === table);
	const of = drawn?.rows[row];
	if (!drawn || !of) return null;
	const track = drawn.tracks.find((one) => one.keyframes.some((kf) => kf.index === row)) ?? null;
	return { drawn, label: { row: of, track } };
}

/** What a count of a publish's labels whose item is gone found, in words. */
export function goneText({ items, gone, labels, examples, said }: GoneLabels): string {
	if (gone === null) return `Not counted: ${said ?? 'no reason was given'}.`;
	if (gone === 0)
		return `Every item labelled here is still in the dataset (${items.toLocaleString()}).`;
	const named = examples.map((key) => key.join(' / ')).join(', ');
	const others = examples.length < gone ? ' and others' : '';
	return `${gone.toLocaleString()} of ${counted(items, 'item')} ${gone === 1 ? 'is' : 'are'} missing, with ${counted(labels ?? 0, 'label')}: ${named}${others}.`;
}

/** The labels made on the item as a whole, by their names: they have no place to be drawn at. */
export const wholeNames = (drawn: DrawnLabels): string[] => [
	...new Set(drawn.rows.filter(isWhole).map(nameOf)),
];
