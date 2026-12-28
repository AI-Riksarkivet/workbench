/**
 * The canvas's controller — the reactive facade the toolbar, sidebar, layers and zoom bind to.
 *
 * The engine (`InteractionManager`, `AnnotationLayer`, `ImageView`) is framework-agnostic: the picture's
 * view is the shared image stage's (`@workbench/image`), the shapes and tools are the layer `ImageViewer`
 * adds over it, and all three are reachable only from the context `ImageViewer` builds. This class is the
 * Svelte 5 runes layer over it, one per open unit:
 *   1. it captures the engine handle (`attach`),
 *   2. mirrors the engine's plain getters and callbacks into reactive state, so the layout components
 *      stay controlled, and
 *   3. owns the layer grouping and the annotation table the sidebar reads.
 *
 * Its reads and writes go through `#lib/api/annotations.api.ts` (the app's DPoP transport, `?project=`
 * on every call): the task's draft, the one store of its work in progress, served as rows and changed by each save
 * (links included). The layout binds to the controller, never to the engine.
 */
import { counted } from '#lib/words.ts';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { Table } from 'apache-arrow';
import {
	buildBatchTable,
	type CommitShape,
	type EngineContext,
	type GeometryUpdate,
	leastSide,
	type Tool,
} from '@workbench/image/edit';
import { DEFAULT_LAYER_COLOUR, boxAt, keyframeShown, type ValueLook } from '@workbench/image';
import { hideable, labelLook, onPicture, unseen, type ClassLook } from './label-look.svelte.ts';
import type { LabelDelta, LabelOp, LabelOutcome, Selection } from '@workbench/labeling/types';
import { canonicalShapeType, engineToolsFor } from '@workbench/labeling/shape-types';
import { PRODUCERS } from '@workbench/labeling/producers';
import { pictureEnd, type Zoomable, type ZoomEnd } from '@workbench/gpu/zoom';
import { rowSignature } from '@workbench/labeling/history';
import { remapSpans } from './span-remap.ts';
import { proposalFields } from './proposal-rows.ts';
import { pointLength, pointSlice } from '#lib/labels/codepoints.ts';
import { textLines } from '#lib/labels/spans.ts';
import {
	type InsertRow,
	type SavePayload,
	type TemporalEdit as TimeEdit,
	buildSavePayload,
	makeInsertRow,
	payloadIsEmpty,
	sameFieldValue,
} from '@workbench/labeling/annotations-client';
import { moveLayer, readLayer, saveAnnotations, type Layer } from '#lib/api/annotations.api.ts';
import { store, type Entry } from '@workbench/arrow/store';
import { readText, textAt, type TextColumn } from '@workbench/image/columns';
import { rowsListed } from '#lib/rows-listed.ts';
import {
	type AnnoRow,
	effectiveField,
	projectRows,
	rawField,
	timeOf,
} from '#lib/labels/annotation-rows.ts';
import type { RegionKeys } from './temporal/time-keys.ts';
import {
	declaredBase,
	MICROSECONDS,
	secondsOf,
	type TimeBase,
} from '@workbench/timeline/time-base';
import {
	isEmpty,
	type LinkChanges,
	type PendingEdits,
	rebased,
	savePayloadOf,
	type Standing,
} from './pending.ts';
import { preparedFor, prepareCredentials } from '#lib/api/client.ts';
import {
	type AnnoLink,
	type EditableField,
	type Expectation,
	type SpanRange,
	type PresenceEdit,
	type UndoOp,
	expectations,
	leaves,
	sameRow,
	sameGeometry,
} from './undo-ops.ts';

export type { AnnoLink, EditableField } from './undo-ops.ts';
import { ProjectedRows } from './projected-rows.svelte.ts';
import { ontologyTools, type TaskDetail } from '#lib/api/projects.types.ts';
import { sentence } from '#lib/projects/presentation.ts';
import {
	type ClassDef,
	classesFor,
	classForKey,
	regionClasses,
	attributeFault,
	submitBlockers,
	type AttrSpec,
	type DeclaredRelation,
} from './classes.ts';
import { ClassChoice } from './class-choice.svelte.ts';
import { classColours } from '#lib/labels/class-colours.ts';
import { branchOf, choosable, isTree, placesOf, standing } from '#lib/labels/class-tree.ts';
import {
	keyframeBeside,
	newTrackId,
	pinnedRows,
	trackRows,
	tracksFrom,
	type Track,
} from '#lib/labels/tracks.ts';
import { formatFrameClock } from '@workbench/timeline/clock';
import {
	type CompareShape,
	type DiffEntry,
	type MaskBits,
	diffVersions,
} from './compare/compare.ts';
import { decodeMask, maskKey, type MaskCell } from './compare/mask-bits.ts';
import {
	type AssistModel,
	type AssistPoint,
	type AssistUnit,
	requestAssist,
	takes,
} from '#lib/api/assist.api.ts';

type TaskOntology = TaskDetail['ontology'];

export type { AnnoRow } from '#lib/labels/annotation-rows.ts';

export type Mode = 'view' | 'edit';

/** One entry of the sidebar's list: a row, or a track standing for all its keyframes through one of them. */
export interface ListEntry {
	row: AnnoRow;
	track: Track | null;
}

/** A model's proposal waiting for a person: a `prediction` row from `model:<name>`. */
const isProposal = (r: AnnoRow): boolean =>
	r.status === 'prediction' && r.source.startsWith('model:');

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A message the canvas says in its live region: the outcome of a save, a relabel, a refusal. */
export interface CanvasNotice {
	tone: 'success' | 'error';
	text: string;
	/** What it is said of, which ends it: `save`, how unsaved work stands, over once a save lands; `edit`, what an edit
	 *  did, over once that edit is undone. One of neither stands until something else is said, a refusal or a loss until
	 *  the person's next act too (`refusalRead`). */
	of?: 'save' | 'edit';
}

/** What the canvas says at the foot of its page (the status bar, `#lib/projects/ProjectStatus.svelte`): its last
 *  outcome, why it is read-only where it is, and where its work stands. */
export interface CanvasSaid {
	notice: CanvasNotice | null;
	readOnly: string | null;
	/** Where the work stands (`saveSaid`), shown and not read out. */
	save: { text: string; error: boolean } | null;
	/** What is read out of it (`announce`): a save that stopped, and the first that lands after one. */
	announce: string | null;
	/** Why the item's picture or work could not be read, while it could not. */
	failure: string | null;
}

/** What a brush stroke commits: a raster mask, or the polygon traced around it. */
const BRUSH_OUTPUTS = ['mask', 'polygon'] as const;

export interface BrushOptions {
	radius: number;
	erasing: boolean;
	maskMode: 'instance' | 'semantic';
	output: (typeof BRUSH_OUTPUTS)[number];
}

/** Display-only image adjustments (1 = neutral on every axis) — see `imageAdjust`. */
export interface ImageAdjust {
	brightness: number;
	contrast: number;
	saturation: number;
}

const NEUTRAL_ADJUST: ImageAdjust = { brightness: 1, contrast: 1, saturation: 1 };

/** A version of the item beside the reader's own, for comparing: another replica's rows, or the model's proposals. */
export interface CompareVersion {
	/** What the panel calls it: "r2 · beta", "Model proposals". */
	name: string;
	/** Another task's rows of the unit, read from its own door; null for the proposals on this item's own rows. */
	table: Table | null;
}

/** The class picker: open over one row, because it was just drawn (Escape then decides whether it stays unlabelled) or
 *  because the person asked to relabel it. */
export interface ClassPicker {
	index: number;
	reason: 'drawn' | 'relabel';
}

/** The columns the layers may be grouped by, where the table holds them. */
const LAYER_COLUMNS = ['label', 'status', 'source', 'group', 'reviewer'];

/** What `row` holds in a column the layers are grouped by: the layer it is in. */
function layerOf(row: AnnoRow | InsertRow, column: string): string {
	const value = (row as unknown as Record<string, unknown>)[column];
	return typeof value === 'string' ? value : '';
}

/** What a person set of a layer: a class's look (`label-look.svelte.ts`), and whether it is hidden. */
interface LayerLook extends ClassLook {
	readonly hidden?: boolean;
}

/** A layer's look as the drawing layer is told it. */
const valueLook = ({ colour, ...look }: LayerLook): ValueLook => ({
	...look,
	colour: colour === undefined ? undefined : hexToNum(colour),
});

/** A layer as the side panel lists it: the annotations holding one value of the column they are grouped by. */
export interface LayerRow extends Required<Omit<LayerLook, 'colour'>> {
	readonly name: string;
	readonly count: number;
	/** Where classes stand under others: how deep this one stands (0 at the top), whether it only groups others, and how
	 *  many stand under it, which are hidden with it. */
	readonly level: number;
	readonly group: boolean;
	readonly under: number;
	/** Whether the picture or the time strip draws any of them, or would: only then may it be hidden. */
	readonly hideable: boolean;
	/** Whether the picture does: only then has it an opacity. */
	readonly drawn: boolean;
	/** The colours its shapes are drawn in (`#rrggbb`): its own, or each of their classes'. */
	readonly colours: readonly string[];
	/** Whether the person gave it a colour or an opacity. */
	readonly changed: boolean;
}

/** The least opacity a layer is given: the eye is what hides one. */
const LEAST_OPACITY = 0.1;

/** Names in the reader's order, as `localeCompare` orders them. Made when the module loads: the first comparison of a
 *  page loads the locale's collation, about 5 ms, which would otherwise fall in the task that hands an item's rows to
 *  the panels. */
const byName = new Intl.Collator().compare;

/** The links the rows of a unit's work carry: each row's `links` is a JSON array of the relations leaving it,
 *  `[{"name", "to_shape"}]`. A cell that is not that array names no link. */
function linksOf(table: Table): AnnoLink[] {
	const cells = table.getChild('links');
	if (!cells) return [];
	const numRows = table.numRows;
	// Read in bulk, and a row's text decoded only where its cell may hold a link (longer than `[]`).
	const text = readText(cells, numRows, 'links');
	let ids: TextColumn | null = null;
	const links: AnnoLink[] = [];
	for (let i = 0; i < numRows; i += 1) {
		if (text.nulls[i] === 1 || text.offsets[i + 1]! - text.offsets[i]! <= 2) continue;
		ids ??= readText(table.getChild('id'), numRows, 'id');
		const from = textAt(ids, i);
		const cell = textAt(text, i);
		if (from === null || cell === null) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(cell);
		} catch {
			continue;
		}
		if (!Array.isArray(parsed)) continue;
		for (const entry of parsed as unknown[]) {
			if (!isPlainObject(entry)) continue;
			const { name, to_shape } = entry;
			if (typeof name === 'string' && typeof to_shape === 'string')
				links.push({ name, from_shape: from, to_shape });
		}
	}
	return links;
}

/** Row `index`'s mask cells: its run lengths and the size of the picture they cover; null where it holds none. */
function maskCellOf(table: Table, index: number): MaskCell | null {
	const counts: unknown = table.getChild('mask')?.get(index);
	const height: unknown = table.getChild('mask_height')?.get(index);
	const width: unknown = table.getChild('mask_width')?.get(index);
	if (typeof counts !== 'string' || counts === '') return null;
	if (typeof height !== 'number' || typeof width !== 'number') return null;
	return { counts, height, width };
}

/** #rrggbb ⇄ 0xRRGGBB — self-contained so the panel needs no engine color util. */
function numToHex(n: number): string {
	return '#' + (n & 0xffffff).toString(16).padStart(6, '0');
}
function hexToNum(hex: string): number {
	return parseInt(hex.replace(/^#/, ''), 16) & 0xffffff;
}

/** Said when the item's work was saved elsewhere while this canvas holds unsaved edits: nothing was read, nothing sent. */
const CONFLICT_HELD =
	'This item was changed elsewhere. Your edits are still here, unsaved: press Save to put them on the changed item.';
/** Said when a save was refused as stale: the changed item is shown, with this canvas's edits on it and still unsaved. */
const CONFLICT_REBASED =
	'This item was changed elsewhere: it was read again and your edits were put back on it, unsaved. Check them, then press Save.';
/** Said, and shown as the canvas's status, when a save landed and the rows could not be read again after it. */
const UNREAD =
	'Saved, but the item could not be read again: it takes no edits until it is. Come back to this window to read it again.';
/** Said when an undo would overwrite a change another save made to its shape since. */
const UNDO_CHANGED =
	'This item was changed elsewhere since this step: undoing it would overwrite that change, so it was left as it is.';
/** Said when a redo would. */
const REDO_CHANGED =
	'This item was changed elsewhere since this step was undone: redoing it would overwrite that change, so it was left as it is.';
/** The annotator's bounds on one save and on an item's work (`annotator.annotations.schema.MAX_SAVE_ROWS`,
 *  `annotator.state.store.MAX_DRAFT_SHAPES`, and the annotator's request body, `WORKBENCH_MAX_BODY_BYTES` as the chart
 *  sets it). */
const MAX_SAVE_ROWS = 5000;
const MAX_DRAFT_SHAPES = 10_000;
const MAX_SAVE_BYTES = 16 * 2 ** 20;
/** Said when an undo or a redo would take its time away from a shape whose time is saved. */
const TIME_KEPT =
	'This step gave a saved shape its time, and a saved shape keeps a time once it has one, so it was left as it is.';
/** Said when the item stops taking edits while this canvas holds unsaved ones; the reason follows. */
export const UNSAVABLE =
	'This item no longer takes your edits, so the ones you had not saved cannot be saved. They are still shown here.';
/** Said when a save was refused as stale and the changed item already holds every edit this canvas had. */
const CONFLICT_LANDED = 'This item was read again: your edits were already saved on it.';
/** Said when a save was refused as stale and the changed item could not be read. */
const CONFLICT_UNREAD =
	'This item was changed elsewhere and could not be read again just now. Your edits are still here, unsaved: press Save to try again.';

const sameTime = (a: TimeEdit | null, b: TimeEdit | null): boolean =>
	a === null || b === null ? a === b : a.time_start === b.time_start && a.time_end === b.time_end;
const sameSpan = (a: SpanRange, b: SpanRange): boolean =>
	a.char_start === b.char_start && a.char_end === b.char_end;

const linkKey = (link: AnnoLink): string =>
	JSON.stringify([link.name, link.from_shape, link.to_shape]);

/** Whether a row holds the item's own text, written once a span is marked in it: its content, not a mark on it. */
const isItemText = (r: AnnoRow): boolean =>
	r.shape === 'text' && r.parentId === '' && r.source === 'dataset';

/** Whether a row may be left out of what the canvas draws (`hideable`): of the rows of text only the spans, since the rest
 *  are the words those are marked in. */
const canHide = (r: AnnoRow): boolean =>
	hideable(r.shape) && (r.shape !== 'text' || r.parentId !== '');

/** What of this canvas's edits a changed item could not take, in the canvas's words; empty when it took them all. */
function notKept(gone: number, links: number): string {
	const parts: string[] = [];
	if (gone > 0)
		parts.push(
			gone === 1
				? 'Your edits to 1 shape the other save removed were not kept.'
				: `Your edits to ${gone} shapes the other save removed were not kept.`,
		);
	if (links > 0)
		parts.push(
			links === 1
				? '1 relation you drew names a shape that is gone and was not kept.'
				: `${links} relations you drew name a shape that is gone and were not kept.`,
		);
	return parts.join(' ');
}

export class AnnotatorController implements Zoomable {
	// ── engine handle + data ──
	/** Raw: the viewer that attached it compares it by identity to detach only its own (`ImageViewer`), and a deep
	 *  proxy of it is never the object it was given. Its engine objects are not reactive state. */
	ctx = $state.raw<EngineContext | null>(null);
	table = $state<Table | null>(null);

	// ── mirrored engine state ──
	mode = $state<Mode>('edit');
	activeTool = $state<Tool>('select');
	selectedIndex = $state<number | null>(null);
	readonly selectedSet = new SvelteSet<number>();
	// true while multi-selecting (Shift/Ctrl-click) — keeps the sidebar on the list so
	// more can be picked, instead of opening the single-annotation detail.
	multiSelect = $state(false);
	/** The picture's scale, image pixels per CSS pixel (`Zoomable`): the zoom controls show it. */
	scale = $state(1);
	// True when the magnetic corner-snap tool can run — a still image is loaded
	// (video frames don't qualify). Gates their toolbar buttons.
	cvCapable = $state(false);
	// Which CV tools have finished their lazy init (wasm + edge/corner maps) — the
	// toolbar shows loading state until then; the E2E suite waits on it.
	readonly cvReady = new SvelteSet<string>();
	// Live magnetic snap state — true while the cursor is locked onto a detected corner
	// (surfaced on the toolbar; the E2E asserts snapping actually engages).
	magneticSnapped = $state(false);
	/** Bumped on every zoom and pan, so what is drawn in screen space over the canvas (the keyboard's cursor)
	 *  follows the view. */
	viewport = $state(0);
	count = $state(0);
	saving = $state(false);
	saveError = $state<string | null>(null);
	/** The last outcome worth saying (a save, a relabel, a refusal), for the canvas's live region. */
	notice = $state<CanvasNotice | null>(null);
	brushOptions = $state<BrushOptions>({
		radius: 20,
		erasing: false,
		maskMode: 'instance',
		output: 'mask',
	});
	// Image display adjustments (1 = neutral). View-only state, not annotation data: it rides a
	// ColorMatrixFilter on the page sprite and is never saved — faded manuscript scans need a
	// contrast lift to trace at all, and that lift must not survive into anyone's annotations.
	imageAdjust = $state<ImageAdjust>({ ...NEUTRAL_ADJUST });

	/** The column the layers are grouped by. */
	groupByColumn = $state('label');
	/** What the person set of the layers of another column than Label, for as long as they are grouped by it. */
	private readonly _layerLooks = new SvelteMap<string, LayerLook>();
	/** The project the open item is of, under which the person's looks of its classes are kept (`label-look.svelte.ts`). */
	private _project = $state('');

	// Local field overlay for sidebar/list display, keyed `${index}:${field}` (the
	// canvas is updated separately via the layer's setFieldOverride). SvelteMap ⇒ edits
	// re-derive `rows` with no manual version counter.
	private readonly _overrides = new SvelteMap<string, string>();

	// Undo and redo of every edit, by annotation id (`./undo-ops.ts`): they outlive a save, whose reload renumbers the
	// rows, so a saved step is undone like an unsaved one and its other side is the next save's.
	private _undo = $state<UndoOp[]>([]);
	private _redo = $state<UndoOp[]>([]);
	/** How many rows the table held when it was read from the server: a row at an index past them was drawn since the
	 *  last save (`buildSavePayload`'s `saved`). */
	private _readRows = $state(0);

	// Structural edits queued for the next Save: shapes drawn (onCommit), by id in the order drawn, and ids removed. A
	// shape drawn since the last save and removed (or its drawing undone) is in both, and a save sends nothing of it
	// (`buildSavePayload`). Flushed by save() then reconciled by _reload(). The sidebar reflects removals at once
	// (filtered from `rows`). Keyed by id, so an action over thousands of shapes looks each one up rather than searching
	// or copying the whole queue per shape.
	private readonly _inserts = new SvelteMap<string, InsertRow>();
	private readonly _deletes = new SvelteSet<string>();
	// Geometry moves of EXISTING shapes, keyed by row index (the canvas already renders
	// them through the shape layer's geometry overlay; this queues them for Save).
	private readonly _geoEdits = new SvelteMap<number, GeometryUpdate>();
	// Re-anchored SPAN offsets, keyed by row index — written only by the transcription-edit remap
	// (offsets are deliberately not editable fields; a free-form edit of one is a corruption
	// vector). Display overlay and Save channel in one.
	private readonly _spanEdits = new SvelteMap<number, { char_start: number; char_end: number }>();
	// Moved or resized TIMES of existing rows (a region dragged on the time axis, a keyframe retimed), keyed by row index:
	// the display overlay and the Save's `temporal` channel in one, as the span edits are for offsets.
	private readonly _temporalEdits = new SvelteMap<number, TimeEdit>();

	private _detachViewport: (() => void) | null = null;
	// POST target for Save (same URL the annotations are GET from). Null ⇒ read-only.
	private _saveUrl = $state<string | null>(null);
	// The Lance version we loaded — echoed on Save for optimistic concurrency (409).
	private _version = $state<number | null>(null);
	/** The store's layer of the rows `table` is drawn over (`docs/design/data-path.md` §7), held while attached. */
	private _layer: Entry | null = null;
	private _releaseLayer: (() => void) | null = null;

	/** Hold `layer` in the store while the canvas draws it, and let the one held before go. */
	private _holdLayer(layer: Layer | null): void {
		const before = this._releaseLayer;
		this._layer = layer?.entry ?? null;
		this._releaseLayer = layer ? store.hold(layer.entry) : null;
		before?.();
	}

	/** The work now: the held layer moved to the revision it is at (only the rows changed since read), or read whole. */
	private _readNow(url: string): ReturnType<typeof readLayer> {
		return this._layer ? moveLayer(url, this._layer) : readLayer(url);
	}

	// ── derived views the layout reads ──

	/** String columns available to group by. */
	readonly groupColumns = $derived.by<string[]>(() => {
		const t = this.table;
		if (!t) return [];
		const names = new Set(t.schema.fields.map((f) => f.name));
		return LAYER_COLUMNS.filter((c) => names.has(c));
	});

	/** The rows `rows` is projected from, kept across tables that only grew. */
	private readonly _projected = new ProjectedRows();

	/** Flat rows for the sidebar list, overlay-aware: each row projected once and again only when an edit changed it
	 *  (`RowProjection`), so an edit or a shape drawn on a table of thousands projects its own rows. */
	readonly rows = $derived.by<AnnoRow[]>(() => {
		const t = this.table;
		if (!t) return [];
		const projected = this._projected.project(t, this.clockBase, this._overrides);
		rowsListed();
		const gone = this._deletes.size === 0 ? null : this._deletes;
		// The span-offset overlay (the transcription-edit remap) wins over the table, exactly as the field overlay does in
		// the projection: a remapped span must RENDER remapped, or the highlight sits on the wrong characters until the
		// save round-trips.
		for (const [index, edit] of this._spanEdits)
			if (projected[index])
				projected[index] = {
					...projected[index],
					charStart: edit.char_start,
					charEnd: edit.char_end,
				};
		for (const [index, time] of this._temporalEdits)
			if (projected[index]) projected[index] = { ...projected[index], ...this._inMediaTime(time) };
		return gone === null ? projected : projected.filter((r) => !gone.has(r.id));
	});

	/** Each layer's annotations, by name: how many (a track counts once, not once per keyframe), of which classes, of
	 *  which the ones that may be hidden, and of those the ones the picture draws. By name in order, or, where classes stand under others, in the project's. */
	private readonly _layerRows = $derived.by(() => {
		const column = this.groupByColumn;
		interface Layer {
			count: number;
			readonly classes: Set<string>;
			readonly hideable: Set<string>;
			readonly drawn: Set<string>;
		}
		const layers = new Map<string, Layer>();
		const layerAt = (name: string) => {
			const layer = layers.get(name) ?? {
				count: 0,
				classes: new Set(),
				hideable: new Set(),
				drawn: new Set(),
			};
			layers.set(name, layer);
			return layer;
		};
		// Every class of the project, held by the item or not: its colour is chosen before the first shape of it is drawn.
		const worded = textLines(this.rows).length > 0;
		if (column === 'label' && this.table !== null)
			for (const { name } of this.classDefs) {
				const layer = layerAt(name);
				layer.classes.add(name);
				const drawn = this.ctx !== null && this._drawnClasses.has(name);
				if (drawn) layer.drawn.add(name);
				if (
					drawn ||
					(this.timeBase !== null && this._timedClasses.has(name)) ||
					(worded && this._textClasses.has(name))
				)
					layer.hideable.add(name);
			}
		for (const r of this.shapes) {
			const layer = layerAt(layerOf(r, column));
			layer.count += 1;
			layer.classes.add(r.label);
			if (onPicture(r.shape)) layer.drawn.add(r.label);
			if (canHide(r)) layer.hideable.add(r.label);
		}
		if (column !== 'label' || !isTree(this.classDefs))
			return [...layers].sort(([a], [b]) => byName(a, b));
		const at = new Map(this.classDefs.map((c, i) => [c.name, i]));
		const place = (name: string) => at.get(name) ?? at.size;
		return [...layers].sort(([a], [b]) => place(a) - place(b) || byName(a, b));
	});

	/** The classes the picture draws labels of, or of a class under them. */
	private readonly _drawnClasses = $derived(this._classesMarking(onPicture));
	/** The classes the time strip draws regions of, or of a class under them. */
	private readonly _timedClasses = $derived(this._classesMarking((shape) => shape === 'segment'));
	/** The classes a line of text is marked with, or a class under them. */
	private readonly _textClasses = $derived(this._classesMarking((shape) => shape === 'text'));

	private _classesMarking(is: (shape: string) => boolean): ReadonlySet<string> {
		return new Set(
			choosable(this.classDefs)
				.filter((c) => c.tools.length === 0 || c.tools.some(is))
				.flatMap((c) => this.classPlaces.get(c.name)?.path ?? c.name),
		);
	}

	/** The layers, as the person sees them. */
	readonly layers = $derived.by<LayerRow[]>(() => {
		const byClass = this.groupByColumn === 'label';
		const looks: ReadonlyMap<string, LayerLook> = byClass
			? labelLook.classes(this._project)
			: this._layerLooks;
		const hiddenClasses = labelLook.hidden(this._project);
		const only = new Set(this.classDefs.filter((c) => c.group).map((c) => c.name));
		return this._layerRows.map(([name, { count, classes, hideable, drawn }]) => {
			const { colour, opacity, hidden = false } = looks.get(name) ?? {};
			const colours = [...classes].map(
				(label) => this.classColour.get(label) ?? numToHex(DEFAULT_LAYER_COLOUR),
			);
			return {
				name,
				count,
				level: byClass ? (this.classPlaces.get(name)?.path.length ?? 1) - 1 : 0,
				group: byClass && only.has(name),
				under: byClass ? branchOf(this.classDefs, name).size - 1 : 0,
				hideable: hideable.size > 0,
				drawn: drawn.size > 0,
				hidden: hideable.size > 0 && (byClass ? hiddenClasses.has(name) : hidden),
				colours: colour === undefined ? [...new Set(colours)] : [colour],
				opacity: opacity ?? 1,
				changed: colour !== undefined || opacity !== undefined,
			};
		});
	});

	/** The hidden classes of the item's shapes while the layers are grouped by another column, whose list does not name
	 *  them. */
	readonly hiddenClasses = $derived.by<string[]>(() => {
		if (this.groupByColumn === 'label') return [];
		const hidden = labelLook.hidden(this._project);
		const held = new Set(this._layerRows.flatMap(([, { hideable }]) => [...hideable]));
		return [...held].filter((label) => hidden.has(label)).sort(byName);
	});

	private _hiddenShapes: ReadonlySet<number> = new Set();
	/** The item's shapes the person has left out of the picture, the time strip or the lines of text, by the rows they are
	 *  listed as: those of a hidden class, in a hidden layer, or of which the look leaves nothing to see, but the ones
	 *  selected; and the tracks hidden each by its own eye. */
	readonly hiddenShapes = $derived.by<ReadonlySet<number>>(() => {
		const column = this.groupByColumn;
		const classes = labelLook.hidden(this._project);
		const layers = new Set(
			[...this._layerLooks].flatMap(([name, { hidden }]) => (hidden ? name : [])),
		);
		const look = labelLook.look;
		// A track is listed as its first keyframe, and selected as the one that stands for it at the playhead.
		const selected = new Set(this.selectedSet);
		for (const { keyframes } of this.tracks) {
			const [first] = keyframes;
			if (first && keyframes.some((k) => selected.has(k.index))) selected.add(first.index);
		}
		const leftOut = (r: AnnoRow): boolean =>
			classes.has(r.label) || layers.has(layerOf(r, column)) || unseen(r.shape, look);
		const hidden = new Set(
			this.shapes.flatMap((r) =>
				canHide(r) && (this.hiddenTracks.has(r.group) || (!selected.has(r.index) && leftOut(r)))
					? r.index
					: [],
			),
		);
		// The same set while it holds the same shapes, so choosing one that is drawn rebuilds nothing drawn from it.
		if (hidden.symmetricDifference(this._hiddenShapes).size > 0) this._hiddenShapes = hidden;
		return this._hiddenShapes;
	});

	/** The currently selected row (single selection), overlay-aware. */
	readonly selected = $derived.by<AnnoRow | null>(() => {
		const i = this.selectedIndex;
		if (i == null) return null;
		return this.rows.find((r) => r.index === i) ?? null;
	});

	/** The review order — predictions first, highest uncertainty first (the active-
	 *  learning queue). The ONE source both the sidebar list and accept-and-advance
	 *  read, so "what to review next" is a sort, not a recompute. The item's own text is no annotation to review. */
	readonly reviewQueue = $derived.by<AnnoRow[]>(() =>
		this.rows
			.filter((r) => !isItemText(r))
			.toSorted((a, b) => {
				const ap = a.status === 'prediction' ? 0 : 1;
				const bp = b.status === 'prediction' ? 0 : 1;
				if (ap !== bp) return ap - bp;
				return (b.uncertainty ?? -1) - (a.uncertainty ?? -1);
			}),
	);

	/** The rows of the item as a person counts them: a track's keyframes are one object, so they are one entry, at the
	 *  position of the track's first keyframe; every other row is its own. */
	readonly shapes = $derived.by<AnnoRow[]>(() => {
		if (this.tracks.length === 0)
			return this.rows.some(isItemText) ? this.rows.filter((r) => !isItemText(r)) : this.rows;
		const first = new Set(this.tracks.map((tr) => tr.keyframes[0]?.index));
		const keyframe = new Set(this.tracks.flatMap((tr) => tr.keyframes.map((k) => k.index)));
		return this.rows.filter((r) => !keyframe.has(r.index) || first.has(r.index));
	});

	/** The sidebar's list without the playhead: the review queue with each track folded into one entry, standing at
	 *  its first keyframe; read again when the rows change, not as the playhead moves. */
	private readonly _listFolded = $derived.by<ListEntry[]>(() => {
		const byIndex = new Map<number, Track>();
		for (const tr of this.tracks) for (const k of tr.keyframes) byIndex.set(k.index, tr);
		const seen = new Set<string>();
		const out: ListEntry[] = [];
		for (const r of this.reviewQueue) {
			const track = byIndex.get(r.index);
			if (!track) {
				out.push({ row: r, track: null });
				continue;
			}
			if (seen.has(track.group)) continue;
			seen.add(track.group);
			out.push({ row: r, track });
		}
		return out;
	});

	/** Each row by its index, for the list's tracks to find the keyframe at the playhead without a scan of the rows. */
	private readonly _rowByIndex = $derived(new Map(this.rows.map((r) => [r.index, r])));

	/** The sidebar's list: the review queue with each track folded into one entry, whose row is its keyframe at the
	 *  playhead (so selecting it selects the box drawn there) or else its first, and which says how many keyframes it
	 *  has over what stretch. As the playhead moves only the tracks' entries are read again. */
	readonly listEntries = $derived.by<ListEntry[]>(() => {
		const folded = this._listFolded;
		if (this.tracks.length === 0) return folded;
		const at = this.timeCursor;
		const rows = this._rowByIndex;
		return folded.map((entry) => {
			const track = entry.track;
			if (!track) return entry;
			const kf = track.keyframes.find((k) => k.t === at) ?? track.keyframes[0];
			return { row: (kf && rows.get(kf.index)) || entry.row, track };
		});
	});

	/** 1-based position of the selection in the review queue (0 if none) + the total. */
	readonly queuePos = $derived.by<{ at: number; of: number }>(() => {
		const of = this.reviewQueue.length;
		const i = this.selectedIndex;
		const idx = i == null ? -1 : this.reviewQueue.findIndex((r) => r.index === i);
		return { at: idx < 0 ? 0 : idx + 1, of };
	});

	/** What the annotation `id` is called where the inspector names another than the one it shows (a link's other end):
	 *  a track by its class and number, as the list names it, any other by its class, or its kind without one, and its
	 *  number in the review list, as the inspector's heading numbers it. */
	shapeName(id: string): string {
		const at = this.reviewQueue.findIndex((r) => r.id === id);
		const row = this.reviewQueue[at];
		if (row === undefined) return 'a removed annotation';
		if (row.group !== '' && this.tracks.some((t) => t.group === row.group))
			return this.trackName(row.group);
		return `${row.label || row.shape || 'annotation'} #${at + 1}`;
	}

	/** The label-class palette — distinct non-empty labels present in the data, so
	 *  "quick label" needs no hardcoded class list (data-derived, like the groups). */
	// The quick-label palette — drawn-shape classes only. Chunk TAG rows (shape_type=
	// "tag", zero geometry) are annotations too but not a drawing class, so they'd just
	// pollute the palette; excluded here (they still show in the review list/table).
	// A task whose ontology names classes offers exactly those a region may take, in the ontology's order (what the
	// number keys pick); an unconstrained canvas offers the labels already on the item, since no list says otherwise.
	readonly labelClasses = $derived.by<string[]>(() =>
		this.classDefs.length > 0
			? regionClasses(this.classDefs).map((c) => c.name)
			: [
					...new Set(
						this.rows
							.filter((r) => r.shape !== 'tag')
							.map((r) => r.label)
							.filter(Boolean),
					),
				].sort(byName),
	);

	/** The task's classes as its captured ontology declares them; empty on an unconstrained canvas. */
	classDefs = $state.raw<ClassDef[]>([]);
	/** Whether the ontology accepts an item with no annotation (`allow_empty`). */
	allowEmpty = $state(false);
	/** Each class's colour, the one the person chose for it, its own or the palette's: the canvas's shapes, the picker
	 *  and the lists draw with it. */
	readonly classColour = $derived(classColours(this.classDefs, labelLook.classes(this._project)));
	/** Where each class stands among them. */
	readonly classPlaces = $derived(placesOf(this.classDefs));
	/** A region may stay unlabelled only on a canvas whose ontology names no class; the submit refuses one otherwise
	 *  (`submitBlockers`, and the annotator's own check). */
	readonly allowsUnlabelled = $derived(this.classDefs.length === 0);
	/** The class the picker starts on: the one last chosen, while it is still one the region may take. */
	lastClass = $state<string | null>(null);
	/** The open class picker, held by its row's annotation id: a save's reload renumbers the rows under it. */
	private _picker = $state<{ id: string; reason: ClassPicker['reason'] } | null>(null);
	/** The class picker, open over a row (at its index in the rows as they are now), or null; closed once its row is
	 *  gone. */
	get picker(): ClassPicker | null {
		const open = this._picker;
		if (open === null) return null;
		const index = this._indexOf(open.id);
		return index === undefined || !this._present(open.id) ? null : { index, reason: open.reason };
	}
	set picker(next: ClassPicker | null) {
		const id = next === null ? null : this._idAt(next.index);
		this._picker = next === null || id === null ? null : { id, reason: next.reason };
	}
	/** What keeps the item from being submitted, read from the rows as they are now. */
	readonly blockers = $derived.by(() =>
		submitBlockers(
			this.classDefs,
			this.rows.map((r) => ({
				index: r.index,
				shape: r.shape,
				label: r.label,
				parentId: r.parentId,
				status: r.status,
				id: r.id,
				attributes: () => this.rowAttributes(r.index),
			})),
			this.allowEmpty,
			{ attributes: this.classAttributes, relations: this._relations, links: this.links },
		),
	);

	/** The classes the picker offers for a row: those its shape may take, or every label offered when the ontology names
	 *  none. */
	classesForRow(index: number): ClassDef[] {
		const shape = this.rows.find((r) => r.index === index)?.shape ?? '';
		// A text span takes the classes that may be drawn as text, a whole-item tag those that may be drawn as a tag, and
		// a region those that may mark it.
		if (this.classDefs.length > 0)
			return shape === 'text' || shape === 'tag'
				? classesFor(this.classDefs, shape)
				: classesFor(regionClasses(this.classDefs), shape);
		return this.labelClasses.map((name) => ({
			name,
			colour: null,
			tools: [],
			required: false,
			meaning: '',
			example: null,
		}));
	}

	/** What is typed, opened and reached in the open picker: its row's classes. */
	readonly choice = new ClassChoice(() => ({
		classes: this.classDefs,
		offered: this.picker ? this.classesForRow(this.picker.index) : [],
	}));

	/** Open the picker over a row: after it is drawn, or to change its class. It starts on the row's own class, else the
	 *  one picked last. */
	openPicker(index: number, reason: ClassPicker['reason'] = 'relabel'): void {
		if (!this.editing) return;
		if (this.classesForRow(index).length === 0) return;
		this.picker = { index, reason };
		this.choice.start(this.rows.find((r) => r.index === index)?.label || this.lastClass);
	}

	/** A key while the picker is open, wherever the focus is (a key pressed the moment a shape is drawn may arrive before
	 *  the picker's field has it): one of its list's (`ClassChoice.key`), or Escape, which closes it. True when the picker
	 *  took the key. */
	pickerKey(key: string): boolean {
		if (!this.picker) return false;
		if (key === 'Escape') {
			this.dismissPicker();
			return true;
		}
		const chosen = this.choice.key(key);
		if (chosen !== null && chosen !== 'moved') this.pickClass(chosen.name);
		return chosen !== null;
	}

	/** Give the picker's row (or the selection, from the keys) a class, and remember it as the next default. */
	pickClass(name: string): void {
		const drawn = this.picker?.reason === 'drawn';
		const target = this.picker?.index ?? this.selectedIndex;
		this.picker = null;
		// On a video a box just drawn and classed is the track worked on next: selected, so the next drag (at another
		// moment) moves it into a keyframe at once; a region of a recording is selected for its transcription. On a still
		// the list stays in front, to draw the next shape.
		// A text span is selected too, so its edges can be moved and its class changed at once.
		const shape = this.rows.find((r) => r.index === target)?.shape;
		const segment = shape === 'segment' || shape === 'text';
		if (drawn && (this.trackMode || segment) && target !== null && target !== undefined)
			this._selectRow(target);
		this.lastClass = name;
		if (target === null || target === undefined) return;
		const picked = [...this.selectedSet];
		if (picked.length > 1 && picked.includes(target)) {
			this.applyLabel(name);
			return;
		}
		if (this.updateField(target, 'label', name))
			this.notice = { tone: 'success', text: `Labeled “${name}”`, of: 'edit' };
	}

	/** Close the picker without a class. A region just drawn on a task whose classes are closed is not kept unlabelled:
	 *  its drawing is undone, and the live region says why. */
	dismissPicker(): void {
		const open = this.picker;
		this.picker = null;
		if (!open || open.reason !== 'drawn' || this.allowsUnlabelled) return;
		// The drawing is the last action: an insert, or a group ending in one (a span and the row of text it was the first in).
		const last = this._undo.at(-1);
		const drawn = last?.kind === 'group' ? last.ops.at(-1) : last;
		if (
			drawn?.kind === 'presence' &&
			drawn.present &&
			this.table !== null &&
			drawn.id === rawField(this.table, 'id', open.index)
		) {
			const span = drawn.row.shape_type === 'text';
			this.undo();
			this._redo = this._redo.slice(0, -1);
			// The undo reselects the row it hid; nothing is selected now, so the next press draws rather than grabbing
			// the hidden shape's handles.
			this._selectRow(null);
			this.notice = {
				tone: 'error',
				text: span
					? 'Not kept: every span on this task needs a class. Mark it again and pick one.'
					: 'Not kept: every region on this task needs a class. Draw it again and pick one.',
			};
		}
	}

	/** Relabel the selection with the class a number key names; true when the key named one. */
	classByKey(key: string): boolean {
		if (!this.editing) return false;
		// Text selected in a line, and no annotation selected: the key labels that stretch as a new span. A selected
		// annotation takes the key first: selecting one drops a pending text selection (`_selectRow`).
		const chosen = this.textSelection;
		if (chosen !== null && this.selectedIndex === null) {
			const picked = classForKey(classesFor(this.classDefs, 'text'), key);
			if (!picked) return false;
			this.textSelection = null;
			this.addTextSpan(chosen.line, chosen.start, chosen.end, picked.name);
			return true;
		}
		const index = this.selectedIndex;
		const classes = index === null ? regionClasses(this.classDefs) : this.classesForRow(index);
		const picked = classForKey(classes, key);
		if (!picked) return false;
		if (index === null) {
			// Nothing selected: the key chooses the class the next region starts with.
			this.lastClass = picked.name;
			this.notice = { tone: 'success', text: `Next region: “${picked.name}”` };
			return true;
		}
		this.pickClass(picked.name);
		return true;
	}

	/** The annotations endpoint for this unit (GET/POST/versions) — null when read-only.
	 *  The compare-versions panel reads history + historical snapshots from it. */
	get annotationsUrl(): string | null {
		return this._saveUrl;
	}
	/** The current rows as id→signature, for diffing against a historical version. */
	readonly currentSignatures = $derived.by<Map<string, string>>(() => {
		const m = new Map<string, string>();
		for (const r of this.rows) m.set(r.id, rowSignature(r));
		return m;
	});

	/** The shape types the OPEN TASK permits, canonical names — empty = unconstrained.
	 *
	 *  Enforcement lives server-side at submit and stays there; this is the same contract read
	 *  EARLY so the rail can decline to offer a tool the task will refuse. Discovering a violation
	 *  after drawing is enforcement that punishes; not offering the tool is enforcement that
	 *  teaches, and the 409 remains as the backstop for any caller that is not this canvas. */
	allowedShapeTypes = $state<string[]>([]);

	/** Engine tool names the rail may show, or null for "no restriction". */
	readonly allowedTools = $derived(engineToolsFor(this.allowedShapeTypes));

	/** What the brush may commit on the open task, by the rule its submit is held to (`validate_against_ontology`, the
	 *  picker's `classesFor`): a mask only where a class takes masks, a traced polygon only where one takes polygons;
	 *  either on an unconstrained task. A brush offered on a polygon-only task commits polygons, so no mask is drawn that
	 *  no class could ever take. */
	readonly brushOutputs = $derived(
		BRUSH_OUTPUTS.filter(
			(output) => this.allowedTools === null || this.allowedShapeTypes.includes(output),
		),
	);

	/** Whether this task wants TEXT SPANS at all.
	 *
	 *  A span is not drawable with a pointer, so it is not in `allowedTools` and the rail can never
	 *  offer it — the affordance lives in the inspector instead, beside the text it ranges over. An
	 *  unconstrained canvas allows it too: with no task there is no rule saying otherwise, and the
	 *  same reasoning that leaves every drawing tool available applies here. */
	readonly allowsTextSpans = $derived(
		this.allowedShapeTypes.length === 0 || this.allowedShapeTypes.includes('text'),
	);

	/** Rows carrying a pending geometry edit. */
	readonly pendingGeometryEdits = $derived(this._geoEdits.size);

	/** Each change of the links (a draw, a removal, an undo or redo of one): the save sends the whole set when it moved
	 *  past what the last save, or the last read, holds. */
	private _linkRevision = $state(0);
	private _savedLinkRevision = $state(0);

	/** What a save would send now, built from the overlays (`buildSavePayload`): the one answer to what is unsaved. An
	 *  overlay that reads what its row already holds (an edit undone back to it) sends nothing. */
	private readonly _payload = $derived.by((): SavePayload | null => {
		const t = this.table;
		if (!t) return null;
		const changed = <V>(
			edits: ReadonlyMap<number, V>,
			held: (index: number, value: V) => boolean,
		) => new Map([...edits].filter(([index, value]) => !held(index, value)));
		return buildSavePayload({
			overrides: this._overrides,
			geoEdits: changed(this._geoEdits, (i, geo) => sameGeometry(geo, this._tableGeometry(i))),
			temporalEdits: changed(this._temporalEdits, (i, time) => sameTime(time, this._tableTime(i))),
			spanEdits: changed(this._spanEdits, (i, span) => sameSpan(span, this._tableSpan(i))),
			inserts: [...this._inserts.values()],
			deletes: [...this._deletes],
			version: this._version,
			resolveId: (index) => rawField(t, 'id', index),
			saved: (index) => index < this._readRows,
			own: (index, field) => rawField(t, field, index),
			links: this._linksToSend(t),
		});
	});

	/** The links a save sends: the whole set when it differs from what the rows were read with, each naming two shapes
	 *  the item will hold (the annotator refuses a link to a shape the work does not hold); null when they are as read.
	 *  `links` itself keeps a link whose shape is removed for now, so an undo of the removal brings the link back. */
	private _linksToSend(t: Table): AnnoLink[] | null {
		if (this._linkRevision === this._savedLinkRevision) return null;
		const sent = this.links.filter(
			(link) => this._present(link.from_shape) && this._present(link.to_shape),
		);
		const read = new Set(linksOf(t).map(linkKey));
		const same = sent.length === read.size && sent.every((link) => read.has(linkKey(link)));
		return same ? null : sent;
	}

	/** Rows queued to be INSERTED on the next save — read-only, so a test can assert that an undo
	 *  actually removed a drawn shape from the payload rather than merely hiding it. */
	readonly pendingInserts = $derived(this._payload?.inserts.length ?? 0);
	/** Set when a save landed and the rows could not be read again after it: what of the edits it did not carry, which
	 *  the read put back on the rows. The canvas still shows what it saved, over the rows as read before it, and takes no
	 *  edit until the read succeeds (`_reread`), since an edit of the rows it shows would be built on a revision the
	 *  save has moved past. */
	private _unreadLater = $state<PendingEdits | null>(null);
	/** Unsaved-edits flag: a save would send something (a field, a geometry, a time or a span edit, a row drawn or
	 *  deleted, the links). */
	readonly dirty = $derived(
		this._payload !== null &&
			!payloadIsEmpty(this._payload) &&
			(this._unreadLater === null || !isEmpty(this._unreadLater)),
	);
	/** Why the page says this reader may not edit this item (their role, the task's state, another's claim). */
	private _heldReason = $state<string | null>(null);
	/** Why this reader may not edit this item now, or null when they may. While set the canvas takes no edit and sends no
	 *  save. */
	readonly readOnly = $derived(this._heldReason ?? (this._unreadLater !== null ? UNREAD : null));
	/** How far the item's own reading has come, as its viewer says: its picture, recording or text, and its labels. */
	opening = $state<'loading' | 'loaded' | 'failed'>('loading');
	/** Why the canvas takes no edit now, in words, or null when it does: `readOnly`'s reason, that the item is not open,
	 *  or that the reader only looks (view mode). Edits made before are still saved, unless `readOnly` says otherwise. */
	readonly held = $derived.by<string | null>(() => {
		if (this.readOnly !== null) return this.readOnly;
		if (this.opening === 'failed') return 'this item could not be opened';
		if (this.mode === 'view') return 'the canvas is in view mode';
		return this.table === null ? 'the item is still being opened' : null;
	});
	/** `held` as the tooltip of a control that is off for it. */
	readonly heldHint = $derived(this.held === null ? undefined : sentence(this.held));
	/** Whether the canvas takes an edit now. Every act that changes the item asks it, whichever key, button or gesture it
	 *  came from, and every control for one is offered by it. */
	readonly editing = $derived(this.held === null);
	/** Whether a shape can be drawn on a picture now: the canvas takes an edit, and the engine that draws it is attached,
	 *  which a text or a recording has none of. */
	readonly canDraw = $derived(this.editing && this.ctx !== null);

	readonly canUndo = $derived(this.editing && this._undo.length > 0);
	readonly canRedo = $derived(this.editing && this._redo.length > 0);

	readonly canSave = $derived(
		this.readOnly === null && this.dirty && !this.saving && this._saveUrl !== null,
	);

	setReadOnly(reason: string | null): void {
		const was = this.readOnly;
		this._heldReason = reason;
		this._editability(was);
		if (reason !== null && was === null && this.dirty) {
			// The item stopped taking edits under unsaved ones (someone else holds it now): they stay on screen, and
			// the person is told at once that no save can take them.
			this._clearAutosaveTimer();
			this.notice = { tone: 'error', text: `${UNSAVABLE} ${reason}`, of: 'save' };
		}
	}

	/** Whether the reader may read the item's work now, as the annotator says with the task (`work_readable`): a
	 *  consensus replica's is its annotator's and its reviewers'. While they may not, nothing of it is asked for: no
	 *  rows, no history, no look at whether it moved. */
	mayRead = $state(false);
	private _granted = Promise.withResolvers<void>();
	/** Settled once the reader may read the work: what a viewer waits for before it asks for the rows. */
	get granted(): Promise<void> {
		return this._granted.promise;
	}
	/** Whether the work is kept from the reader, and none of it is here. */
	readonly withheld = $derived(!this.mayRead && this.table === null);

	setMayRead(may: boolean): void {
		if (may === this.mayRead) return;
		this.mayRead = may;
		if (!may) {
			this._granted = Promise.withResolvers();
			return;
		}
		this._granted.resolve();
		// The reader's again after a while it was not: whoever held it meanwhile may have changed it, untold here.
		if (this.table !== null) void this.remoteChange(null);
	}

	/** How the viewer open now reads the item's rows, once the reader may (`granted`), and attaches them: set by the
	 *  viewer, and asked again by `letGoOfWork`. */
	readWork: (() => void) | null = null;

	/** Let go of an item's work the reader may no longer read, and that holds nothing unsaved: its rows, what is drawn of
	 *  them, the selection and the undo steps. The engine stays, so the picture stands as it is, and the viewer reads the
	 *  work again once the reader may. */
	letGoOfWork(): void {
		const { table } = this;
		if (table === null) return;
		this.clearSelection();
		this._undo = [];
		this._redo = [];
		this._resetOverlays();
		this._saveUrl = null;
		this._version = null;
		this._behind = false;
		this._unreadLater = null;
		this.autosaveHalted = null;
		this.saveError = null;
		this.failedSave = null;
		this.table = null;
		this._holdLayer(null);
		this._readRows = 0;
		this.count = 0;
		this.links = [];
		this._savedLinkRevision = this._linkRevision;
		const shapes = this.ctx?.shapes;
		if (shapes) {
			shapes.clearOverrides();
			shapes.clearDeleted();
			shapes.load(buildBatchTable(table.schema, []));
			this._pushLinksToCanvas();
			this._syncTracks();
			shapes.sync();
		}
		this.opening = 'loading';
		this.readWork?.();
	}

	/** Make drawing follow `readOnly`, which was `was`. */
	private _editability(was: string | null): void {
		if (this.readOnly === null) {
			// The item became editable (claimed, taken up for review, read again): drawing comes back with it.
			if (was !== null) this._setMode('edit');
			return;
		}
		this.picker = null;
		this._setMode('view');
	}

	// ── engine lifecycle ──

	/** Called by a spatial viewer once its engine + data are ready. `saveUrl` (the
	 *  annotations endpoint) enables the local-first Save; omit it for read-only. */
	attach(ctx: EngineContext, layer: Layer, saveUrl?: string): void {
		const { table } = layer;
		this.ctx = ctx;
		this.table = table;
		this._readRows = table.numRows;
		this.count = table.numRows;
		this._saveUrl = saveUrl ?? null;
		this._version = saveUrl === undefined ? null : layer.version;
		this._holdLayer(layer);
		this._adoptLinks(table);
		this.attachEngine(ctx);
	}

	/** Called by a spatial viewer whose stage was made again (a video's, once its decoder gave the film up): draw the rows
	 *  held here on its engine, unsaved edits, links and selection as they stand. Nothing is read, since a new stage is no
	 *  news of the work, and rows read now would lack what is not saved. False when no rows are held yet: the viewer reads
	 *  them. */
	attachAgain(ctx: EngineContext): boolean {
		const { table } = this;
		if (table === null) return false;
		const { shapes } = ctx;
		// The layer writes a field over the codes of the rows it has read, so it reads them first.
		shapes.load(table);
		shapes.sync();
		for (const [index, geo] of this._geoEdits)
			shapes.setOverride(index, { ...geo, polygon: geo.polygon ?? [] });
		for (const [key, value] of this._overrides) {
			const sep = key.indexOf(':');
			shapes.setFieldOverride(Number(key.slice(0, sep)), key.slice(sep + 1), value);
		}
		for (const id of this._deletes) {
			const index = this._indexOf(id);
			if (index !== undefined) shapes.setDeleted(index);
		}
		shapes.sync();
		this.ctx = ctx;
		this._pushLinksToCanvas();
		this.attachEngine(ctx);
		return true;
	}

	/** Hook this canvas to the engine that draws its rows, with the tool, the mode and the selection in hand. A viewer
	 *  calls it itself while the item's work is withheld (`mayRead`), so the picture alone is zoomed and moved as ever. */
	attachEngine(ctx: EngineContext): void {
		this._detachViewport?.();
		this.ctx = ctx;
		const im = ctx.interaction;
		im.setEditMode(this.mode === 'edit');
		im.setTool(this.activeTool);
		im.setBrushOptions(this.brushOptions);
		// Adjustments survive a unit change / video frame swap: a contrast lift chosen for a faded
		// volume applies to the next page too, until reset. Guarded so a neutral state never touches
		// the image view (an engine double with no image view attaches in a harness).
		if (this.imageAdjusted) this._applyImageAdjust();
		this.cvCapable = im.cvCapable; // still image loaded ⇒ the magnetic CV tool is available
		this.cvReady.clear();
		im.onCvToolReady = (tool) => this.cvReady.add(tool);
		im.onRefuse = (text) => (this.notice = { tone: 'error', text });
		this.magneticSnapped = false;
		im.onMagneticSnap = (snapped) => (this.magneticSnapped = snapped);
		// The CANVAS path, and the one that matters for relations: an annotator picks the target by clicking the shape,
		// not a sidebar row (selecting a row swaps the list out for the detail pane, so there is no list left to click).
		// An armed relation takes the click as its endpoint before the engine selects anything, as `select()` does, so the
		// panel, the handles and the keys stay on the one shape selected.
		im.takesPick = (index) => this._linkPick(index);
		im.onSelect = (index) => {
			if (index === null) this._disarmLink();
			this.selectedIndex = index;
			this._mirrorSelection(im.getSelectedSet());
		};
		// A locked track's box is selected without handles: it takes no edit until it is unlocked.
		im.canEdit = (index) => !this._lockedRow(index);
		im.onChange = (index, geo) => {
			// On a video, a box moved off its keyframe's moment is a new keyframe of its track at the playhead.
			if (this.trackMode && this._keyframeAt(index, geo)) return;
			// drag-end geometry of an existing shape → queue for Save (canvas already updated)
			// `before` is what a redo/undo must restore: the PENDING edit if one exists, else null
			// meaning "the row's own geometry from the table".
			this._moveShape(index, geo);
			// A keyframe moved on its own frame: its track's two stretches either side of it are drawn anew.
			if (this.trackMode) this._syncTracks();
		};
		im.onCommit = (shape) => {
			// The tools commit every gesture, clicks included. A box with a side too short on the screen to be dragged to is a
			// click that slipped: judged here rather than in the tool, because what a click means is the canvas's to say.
			const slipped =
				shape.type === 'rect' && Math.min(shape.width, shape.height) < leastSide(ctx.image.zoom);
			// An armed assist model takes the gesture as its prompt: a click is a segmenter's point, a drawn box the region
			// it looks in. Nothing is drawn by hand while it is armed.
			const armed = this.assistModel;
			if (armed !== null) {
				const click = shape.type !== 'rect' || slipped;
				if (click && takes(armed, 'points'))
					this.addAssistPoint(shape.x + shape.width / 2, shape.y + shape.height / 2);
				else if (!click && takes(armed, 'box')) {
					this.finishAssistSession();
					void this.assist({
						region: { x: shape.x, y: shape.y, width: shape.width, height: shape.height },
					});
				} else
					this.notice = {
						tone: 'error',
						text: click
							? `${armed.title} takes a box: drag one over what it should look at.`
							: `${armed.title} takes clicks: click on what it should find.`,
					};
				return;
			}
			if (!slipped) {
				const index = this._appendInsert(this._buildInsert(shape));
				if (index >= 0) this.openPicker(index, 'drawn');
			}
		};

		// chain (never overwrite) the image viewport hook the image stage installed, so
		// scale tracks wheel-zoom + pan + the zoom buttons alike.
		const img = ctx.image;
		const prev = img.onViewportChange;
		img.onViewportChange = (bounds) => {
			prev?.(bounds);
			this.scale = img.scale;
			this.viewport += 1;
		};
		this._detachViewport = () => {
			img.onViewportChange = prev;
		};
		this.scale = img.scale;
		// The one selected goes last: it is the one the engine then holds the handles of.
		const one = this.selectedIndex;
		const chosen = [...this.selectedSet].filter((i) => i !== one);
		for (const i of one === null ? chosen : [...chosen, one]) im.select(i, true);
		this._syncLayers();
		this._syncTracks();
	}

	/** Let go of the engine and of the rows it draws. */
	detach(): void {
		this.detachEngine();
		this.detachTable();
	}

	/** Let go of the engine alone, the rows and what is unsaved on them kept for the next (`attachAgain`): every hook
	 *  `attachEngine` installed, not just the viewport chain.
	 *
	 *  It hands the engine EIGHT closures that capture `this`: seven InteractionManager
	 *  callbacks and the chained `image.onViewportChange`. Clearing only the viewport left the
	 *  other seven live, so an engine event after teardown still wrote this controller's `$state`
	 *  and re-evaluated its deriveds from a destroyed effect — which is precisely what Svelte
	 *  reports as `derived_inert`. Release them all, and release them BEFORE `ctx` is nulled
	 *  (they are reached through it). */
	detachEngine(): void {
		this._detachViewport?.();
		this._detachViewport = null;
		const im = this.ctx?.interaction;
		if (im) {
			im.onCvToolReady = undefined;
			im.onMagneticSnap = undefined;
			im.onSelect = undefined;
			im.takesPick = null;
			im.onChange = undefined;
			im.onCommit = undefined;
			im.onRefuse = undefined;
		}
		this.ctx = null;
	}

	// ── toolbar / mode ──
	setTool(tool: Tool): void {
		this.activeTool = tool;
		this.ctx?.interaction.setTool(tool);
	}
	toggleMode(): void {
		if (this.readOnly !== null) return;
		// A region just drawn is not left without the class its task asks for.
		if (this.mode === 'edit') this.dismissPicker();
		this._setMode(this.mode === 'edit' ? 'view' : 'edit');
	}
	/** Put the canvas, and the engine that draws on it, in `mode`: leaving edit mode lets go of the tool, the model and
	 *  the relation in hand, which only make edits. */
	private _setMode(mode: Mode): void {
		this.mode = mode;
		this.ctx?.interaction.setEditMode(mode === 'edit');
		if (mode === 'edit') return;
		this.setTool('select');
		this.setAssistModel(null);
		this._disarmLink();
	}
	setBrushOptions(patch: Partial<BrushOptions>): void {
		// An output the task's classes cannot take is not chosen; the rest of the change is.
		const { output, ...rest } = patch;
		const allowed = output !== undefined && this.brushOutputs.includes(output);
		this.brushOptions = { ...this.brushOptions, ...rest, ...(allowed ? { output } : {}) };
		this.ctx?.interaction.setBrushOptions(this.brushOptions);
	}

	// ── image adjustments (display-only; never saved) ──
	get imageAdjusted(): boolean {
		const a = this.imageAdjust;
		return a.brightness !== 1 || a.contrast !== 1 || a.saturation !== 1;
	}
	setImageAdjust(patch: Partial<ImageAdjust>): void {
		this.imageAdjust = { ...this.imageAdjust, ...patch };
		this._applyImageAdjust();
	}
	resetImageAdjust(): void {
		this.imageAdjust = { ...NEUTRAL_ADJUST };
		this._applyImageAdjust();
	}
	private _applyImageAdjust(): void {
		const { brightness, contrast, saturation } = this.imageAdjust;
		this.ctx?.image.setImageAdjustments(brightness, contrast, saturation);
	}

	// ── selection ──
	select(index: number | null): void {
		// While a relation is armed, a click on a shape is an ENDPOINT, not a selection. Letting it
		// also change the selection would move the sidebar out from under the annotator mid-link.
		if (index !== null && this._linkPick(index)) return;
		// Letting go of the selection (Escape, a press on no shape) lets go of the relation drawn from it.
		if (index === null) this._disarmLink();
		this._selectRow(index);
	}

	/** Choose annotation `index` from a list of them, not where it is drawn: a region of time is gone to as well, unless a
	 *  relation being drawn took the choice as its end. */
	pick(index: number): void {
		if (this._linkPick(index)) return;
		this._selectRow(index);
		const row = this.rows.find((r) => r.index === index);
		if (row?.shape === 'segment' && row.tStart !== null) this.seekTime?.(row.tStart);
	}

	/** Selection WITHOUT the link interception. Undo/redo must reach this directly: routing an
	 *  internal reselect through `select()` would feed the undone row into a half-drawn link. */
	private _selectRow(index: number | null): void {
		// Choosing an annotation leaves any text selected in a line: a class key now relabels the annotation.
		if (index !== null) this.textSelection = null;
		this.multiSelect = false;
		this.selectedIndex = index;
		this.selectedSet.clear();
		if (index !== null) this.selectedSet.add(index);
		// The picture draws the same selection; a recording and a text have none.
		this.ctx?.interaction.select(index);
	}
	/** Toggle an annotation in the multi-selection (Shift/Ctrl-click) — the `picked`
	 *  target for bulk ops ("apply to selection", Label Studio). */
	toggleSelect(index: number): void {
		this.multiSelect = true;
		if (!this.selectedSet.delete(index)) this.selectedSet.add(index);
		this.selectedIndex = [...this.selectedSet].at(-1) ?? null;
		this.ctx?.interaction.select(index, true);
	}
	clearSelection(): void {
		this.select(null);
	}
	/** Set a status on the WHOLE multi-selection — a bulk verdict through the picked seam. */
	bulkStatus(status: string): void {
		const picked = [...this.selectedSet];
		if (picked.length === 0) return;
		this.apply({
			target: { level: 'picked', indices: picked },
			producer: 'human',
			op: 'verdict',
			execution: 'interactive',
			payload: { fields: { status } },
		});
	}

	// ── relations ────────────────────────────────────────────────────────────────────────────────
	//
	// The ontology declares relations and the annotator validates them; this is where a person DRAWS one, so a
	// task declaring a REQUIRED relation (KIE, DocVQA) can be submitted.
	//
	// Two clicks, not a drag: a drag between two small boxes on a zoomed canvas is a precision task,
	// and it collides with the marquee/pan gestures the same pointer already owns.

	/** The links drawn on this unit. Rides the draft beside `shapes`. */
	links = $state<AnnoLink[]>([]);
	/** The relation being drawn, or null. Set from the task's ontology by the shell. */
	linkMode = $state<string | null>(null);
	/** The first endpoint picked, waiting for its target. */
	pendingLinkFrom = $state<string | null>(null);
	/** Relation names this task declares. Empty ⇒ the unit has no relations to draw. */
	relationNames = $state<string[]>([]);
	/** The relations as the task declares them, which its submit is held to. */
	private _relations = $state.raw<readonly DeclaredRelation[]>([]);
	/** Classes the TASK declares as drawable with `text` — the only legitimate labels for a span.
	 *
	 *  NOT `labelClasses`, which is derived from labels already present in the table: on a page whose
	 *  only rows are `line`, that offers `line` as the class for a span, and a span labelled with its
	 *  parent's class is meaningless. Observed live before this existed.
	 *
	 *  Empty on an unconstrained canvas, where the caller falls back to a plain name. */
	textSpanClasses = $state<string[]>([]);

	// ── item-level classification (the Label-Studio "Choices" question, over any modality) ──
	/** Classes the TASK declares as `tag`-drawable — item-level choices, not shapes. Set from the
	 *  ontology by the shell, exactly like `textSpanClasses`. Empty ⇒ no classification bar. */
	tagClasses = $state<string[]>([]);
	/** The whole-item labels the item was sent with as suggestions, each with its source (`suggestedTags` in
	 *  `#lib/projects/item-columns.ts`): set by the shell, offered by the side panel until the item has them. */
	suggested: ReadonlyMap<string, string> = $state.raw(new Map());
	/** The item's current tags — one `tag` row per active choice, deletes respected. MULTILABEL by
	 *  design (the safe superset — CVAT's image tags and LS's `choice="multiple"` behave so);
	 *  single-choice enforcement belongs to the ontology's validators at submit, not to the bar. */
	readonly activeTags = $derived(
		new Set(this.rows.filter((r) => r.shape === 'tag' && r.label).map((r) => r.label)),
	);
	// ── transcription (the row's `text` facet — the primary content, not a tool or a field) ──
	/** Per declared class: whether its regions CARRY TRANSCRIBED TEXT. Set from the ontology by
	 *  the shell, exactly like `tagClasses`. Empty ⇒ no task constraint — the workspace's
	 *  historical behaviour (the text editor offered everywhere) is the unconstrained fallback. */
	classTranscribe = $state<Record<string, boolean>>({});
	/** Whether the inspector should OFFER transcription editing for a row of `label`.
	 *
	 *  Unconstrained (no ontology, or no classes declared) ⇒ yes, everywhere — the pre-declaration
	 *  behaviour. Constrained ⇒ yes only where declared; a row whose label is NOT a declared class
	 *  (an unlabeled draft, a document row) stays editable, because no declaration covers it and
	 *  refusing on a rule that does not exist would be a wrong answer. This is what makes
	 *  "transcription" answerable in the model at last: a detection box does not offer a text
	 *  field it has no business carrying, an OCR paragraph does. */
	offersTranscription(label: string): boolean {
		// A declared class answers with its declaration; everything else (no ontology, or a label
		// no class covers) is unconstrained and stays editable.
		return this.classTranscribe[label] ?? true;
	}

	// ── per-row ATTRIBUTES (the ontology's typed per-class fields: reading order, script, …) ──
	/** Attribute declarations per CLASS, from the task's ontology — set by the shell exactly like
	 *  `tagClasses`. Empty ⇒ no attribute editor. Values are edited as STRINGS: the submit
	 *  validator parses int/bool/enum from strings, so the string IS the wire value. */
	classAttributes = $state<Record<string, AttrSpec[]>>({});
	/** The declared attributes for a row's class — [] when its class declares none. */
	attributesFor(label: string): AttrSpec[] {
		return this.classAttributes[label] ?? [];
	}
	/** A row's `metadata` as the object it holds (overlay-aware), or null when it holds no object: unparseable, an
	 *  array or a scalar. An empty column is an empty object. */
	private _metadataOf(index: number): Record<string, unknown> | null {
		const raw = this.rows.find((r) => r.index === index)?.metadata || '{}';
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return null;
		}
		return isPlainObject(parsed) ? parsed : null;
	}
	/** A row's current attribute values for the editor: each key's value as the string the editor shows. */
	rowAttributes(index: number): Record<string, string> {
		const metadata = this._metadataOf(index) ?? {};
		return Object.fromEntries(
			Object.entries(metadata).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
		);
	}
	/** Set (or clear, with '') ONE attribute on a row, merged into its metadata: every other key keeps its value as it
	 *  is, nested ones included. A field edit like any other, so it rides the same overlay, undo stack and Save delta.
	 *  Metadata that holds no object is refused in words rather than replaced, since writing over it would lose it. */
	setAttribute(index: number, name: string, value: string): void {
		if (!this.editing) return;
		const metadata = this._metadataOf(index);
		if (metadata === null) {
			this.notice = {
				tone: 'error',
				text: `This annotation's metadata is not an object, so ${name} cannot be set without losing it.`,
			};
			return;
		}
		const next = { ...metadata };
		if (value === '') delete next[name];
		else next[name] = value;
		this.updateField(index, 'metadata', JSON.stringify(next));
	}

	/** Toggle an item-level choice: on ⇒ append a `tag` row (rides the same insert overlay, undo
	 *  stack and Save delta as a drawn shape); off ⇒ delete that row. The chip IS the row. A label
	 *  the item was sent with is that suggestion taken, and names its source. */
	toggleTag(label: string): void {
		if (!this.editing) return;
		const existing = this.rows.find((r) => r.shape === 'tag' && r.label === label);
		if (existing) {
			this.deleteRow(existing.index);
			return;
		}
		this._appendInsert(
			makeInsertRow({
				shape_type: 'tag',
				label,
				status: 'accepted',
				source: this.suggested.get(label) ?? 'human',
			}),
		);
	}

	/** Take the links the rows a viewer attaches carry (each row's `links`, the relations leaving it), unless this canvas
	 *  holds link edits no save has carried yet: those are newer than the rows. */
	private _adoptLinks(table: Table): void {
		if (this._linkRevision !== this._savedLinkRevision) return;
		this.links = linksOf(table);
		this._pushLinksToCanvas();
	}

	/** Arm link-drawing for `name`, or disarm when it is already armed (a toggle, like the tools).
	 *
	 *  Arming ADOPTS the annotation currently being inspected as the source. The rail lives in that
	 *  annotation's inspector, so "link answers" plainly means "link THIS one", and the sidebar
	 *  replaces the list with the detail on selection — asking for a source click after arming would
	 *  be both redundant and, from the sidebar, impossible. The next click is the TARGET.
	 *
	 *  A canvas armed with nothing selected still works: the first click becomes the source. */
	toggleLinkMode(name: string): void {
		if (!this.editing) return;
		const arming = this.linkMode !== name;
		this.linkMode = arming ? name : null;
		this.pendingLinkFrom = arming ? (this.selected?.id ?? null) : null;
	}

	/** Feed a picked row into the pending link. Returns true when the click was CONSUMED, so the
	 *  caller does not also treat it as an ordinary selection. */
	private _linkPick(index: number): boolean {
		if (!this.linkMode || !this.editing) return false;
		const id = this.rows.find((r) => r.index === index)?.id;
		if (!id) return false;
		if (this.pendingLinkFrom === null) {
			this.pendingLinkFrom = id;
			return true;
		}
		if (this.pendingLinkFrom === id) {
			// Clicking the source again CANCELS the relation. A self-link is meaningless for every relation this
			// model can express, and silently ignoring the click would read as a broken canvas.
			this._disarmLink();
			return true;
		}
		// The source stays the source: the next click links it to another target, until the relation is disarmed or the
		// selection let go.
		this.addLink({ name: this.linkMode, from_shape: this.pendingLinkFrom, to_shape: id });
		return true;
	}

	/** Disarm the relation being drawn, and forget its source. */
	private _disarmLink(): void {
		this.linkMode = null;
		this.pendingLinkFrom = null;
	}

	/** Add a link, undoably. A duplicate is a no-op rather than a second identical edge. */
	addLink(link: AnnoLink): void {
		if (!this.editing) return;
		const exists = this.links.some(
			(l) =>
				l.name === link.name && l.from_shape === link.from_shape && l.to_shape === link.to_shape,
		);
		if (exists) return;
		this.links = [...this.links, link];
		this._linkRevision += 1;
		this._pushLinksToCanvas();
		this._pushUndo({ kind: 'link', link, created: true });
	}

	/** Remove a link, undoably. */
	removeLink(link: AnnoLink): void {
		if (!this.editing) return;
		const before = this.links.length;
		this.links = this.links.filter(
			(l) =>
				!(l.name === link.name && l.from_shape === link.from_shape && l.to_shape === link.to_shape),
		);
		if (this.links.length === before) return;
		this._linkRevision += 1;
		this._pushLinksToCanvas();
		this._pushUndo({ kind: 'link', link, created: false });
	}

	/** The links touching a shape id — what the panel renders beside a selected annotation. */
	linksFor(id: string): AnnoLink[] {
		return [...(this._linksByShape.get(id) ?? [])];
	}

	/** The links by each shape they touch, built once per change of the links: an action over thousands of shapes asks
	 *  each its links without searching them all per shape. */
	private readonly _linksByShape = $derived.by(() => {
		const by = new Map<string, AnnoLink[]>();
		for (const link of this.links)
			for (const end of new Set([link.from_shape, link.to_shape])) {
				const touching = by.get(end);
				if (touching === undefined) by.set(end, [link]);
				else touching.push(link);
			}
		return by;
	});

	/** Push the links to the CANVAS as row indices.
	 *
	 *  The model addresses endpoints by shape ID (a draft is replaced whole on every save, so an
	 *  index would silently re-point at a different shape); the engine knows rows by position and has
	 *  never known what an annotation is called. This is the one place those two facts meet, and it
	 *  is re-run whenever either side changes — a reload renumbers rows, which would otherwise leave
	 *  every edge pointing somewhere arbitrary.
	 *
	 *  A link whose endpoint is not in the current table is DROPPED rather than clamped: a link to a
	 *  row that is not here has no honest position, and drawing it at row 0 would be a lie the
	 *  annotator could not tell from a real edge.
	 */
	private _pushLinksToCanvas(): void {
		const labels = this.ctx?.shapes;
		if (!labels) return;
		// No link, no edge: the rows are not projected to find none.
		if (this.links.length === 0) {
			labels.setLinks([]);
			return;
		}
		// Each end looked up by id, not through `rows`: a link pushed in the middle of an action builds no list.
		const at = (id: string) => (this._present(id) ? this._indexOf(id) : undefined);
		const edges: { from: number; to: number }[] = [];
		for (const link of this.links) {
			const from = at(link.from_shape);
			const to = at(link.to_shape);
			if (from === undefined || to === undefined) continue;
			edges.push({ from, to });
		}
		labels.setLinks(edges);
	}

	deleteSelected(): void {
		if (this.selectedIndex == null) return;
		this.deleteRow(this.selectedIndex);
	}

	/** Delete ANY row by index — the undoable delete the canvas and the span surface share. Split
	 *  from deleteSelected so a child row (a text-span tag's ✕) can be removed without first
	 *  stealing the selection from the parent being annotated. */
	deleteRow(i: number): boolean {
		const id = this._idAt(i);
		if (id === null || !this._present(id) || this._refusesEdit(i)) return false;
		// The shape as it stands, so an undo after the removal was saved draws it again, its relations with it.
		this._pushUndo({
			kind: 'presence',
			id,
			row: this._rowNow(i),
			links: this.linksFor(id),
			present: false,
		});
		this._remove(id);
		if (this.selectedIndex === i) this.select(null);
		this._outcomeOver();
		return true;
	}

	/** Take a shape off the item: the save removes a saved one, and sends nothing of one drawn since the last save. The
	 *  delete overlay hides it from the renderer and from hit-testing at once, so the canvas and the sidebar give one
	 *  answer before any save reloads the table. */
	private _remove(id: string): void {
		const index = this._indexOf(id);
		if (index === undefined || this._deletes.has(id)) return;
		this._deletes.add(id);
		this.ctx?.shapes.setDeleted(index);
		this._shapesChanged();
		// A keyframe deleted: its track is drawn from the keyframes left.
		if (this.trackMode) this._tracksChanged();
	}

	/** Put a shape back: one removed since the last save is shown again, and one the item no longer holds is drawn again
	 *  under its own id (the annotator takes a new shape of an id its work does not hold), its relations with it. */
	private _restore(id: string, row: InsertRow, links: readonly AnnoLink[]): void {
		if (this._deletes.delete(id)) {
			const index = this._indexOf(id);
			if (index !== undefined) this.ctx?.shapes.unsetDeleted(index);
			this._shapesChanged();
			if (this.trackMode) this._tracksChanged();
			return;
		}
		if (this._indexOf(id) !== undefined) return;
		this._append({ ...row });
		this._restoreLinks(id, links);
	}

	/** Whether applying `op` draws its shape again as a row the table does not hold (`_redraw`). */
	private _redraws(op: PresenceEdit, direction: 'undo' | 'redo'): boolean {
		return (
			op.present === (direction === 'redo') &&
			!this._deletes.has(op.id) &&
			this._indexOf(op.id) === undefined
		);
	}

	/** Draw shapes the item no longer holds again, as `_restore` does each, appended to the table as one: grown a row at a
	 *  time, the table would cost each row all of it (Arrow builds every batch anew on a concat). */
	private _redraw(ops: readonly PresenceEdit[]): void {
		this._appendRows(ops.map((op) => ({ ...op.row })));
		for (const op of ops) this._restoreLinks(op.id, op.links);
	}

	/** Put back the relations of shape `id`, drawn again, that name shapes the item shows. */
	private _restoreLinks(id: string, links: readonly AnnoLink[]): void {
		if (links.length === 0) return;
		const held = new Set(this.links.map(linkKey));
		const back = links.filter(
			(link) =>
				!held.has(linkKey(link)) &&
				[link.from_shape, link.to_shape].every((end) => end === id || this._present(end)),
		);
		if (back.length > 0) {
			this.links = [...this.links, ...back];
			this._linkRevision += 1;
			this._linksChanged();
		}
	}

	/** Whether the item shows a shape of this id now. */
	private _present(id: string): boolean {
		return this._indexOf(id) !== undefined && !this._deletes.has(id);
	}

	/** The annotation id of the row at `index`. */
	private _idAt(index: number): string | null {
		return this.table ? rawField(this.table, 'id', index) : null;
	}

	private _ids: { table: Table; at: Map<string, number> } | null = null;

	/** The row index of annotation `id` in the table now, read once per table. */
	private _indexOf(id: string): number | undefined {
		const t = this.table;
		if (t === null) return undefined;
		if (this._ids?.table !== t) {
			const at = new Map<string, number>();
			const ids = readText(t.getChild('id'), t.numRows, 'id');
			for (let i = 0; i < t.numRows; i += 1) {
				const each = textAt(ids, i);
				if (each !== null) at.set(each, i);
			}
			this._ids = { table: t, at };
		}
		return this._ids.at.get(id);
	}

	/** A row's own geometry from the table, before any pending edit. */
	private _tableGeometry(index: number): GeometryUpdate {
		const t = this.table;
		const at = (field: string): number => {
			const v: unknown = t?.getChild(field)?.get(index);
			return typeof v === 'number' ? v : 0;
		};
		const outline: unknown = t?.getChild('polygon')?.get(index);
		return {
			x: at('x'),
			y: at('y'),
			w: at('width'),
			h: at('height'),
			polygon:
				outline != null && typeof outline === 'object' && Symbol.iterator in outline
					? Array.from(outline as Iterable<number>, Number)
					: null,
		};
	}

	/** The row at `index` as it stands now, its pending edits on it, in the shape a save draws it with. */
	private _rowNow(index: number): InsertRow {
		const t = this.table;
		const id = this._idAt(index);
		const drawn = id === null ? undefined : this._inserts.get(id);
		const geo = this._geoEdits.get(index) ?? this._tableGeometry(index);
		const placed = {
			x: geo.x,
			y: geo.y,
			width: geo.w,
			height: geo.h,
			polygon: geo.polygon ?? [],
		};
		if (drawn) return { ...drawn, ...placed };
		const cell = (field: string): unknown => t?.getChild(field)?.get(index);
		const text = (field: string): string => {
			const v = cell(field);
			return typeof v === 'string' ? v : '';
		};
		const count = (field: string): number | null => {
			const v = cell(field);
			return typeof v === 'number' ? v : null;
		};
		const own = (field: EditableField): string =>
			(t ? effectiveField(t, this._overrides, field, index) : null) ?? '';
		const time = this._temporalEdits.get(index) ?? this._tableTime(index);
		const span = this._spanEdits.get(index) ?? this._tableSpan(index);
		const confidence = count('confidence');
		const version = text('model_version');
		return makeInsertRow({
			id: id ?? undefined,
			shape_type: own('shape_type') || 'bbox',
			...placed,
			rotation: count('rotation') ?? 0,
			// A time only where the item's dataset declares its base: the annotator refuses one on any other item.
			...(time === null || this.timeBase === null ? {} : time),
			mask: text('mask'),
			mask_height: count('mask_height'),
			mask_width: count('mask_width'),
			label: own('label'),
			text: own('text'),
			group: own('group'),
			status: own('status') || 'accepted',
			source: text('source') || 'human',
			parent_id: text('parent_id'),
			...span,
			confidence,
			uncertainty: count('uncertainty'),
			model_version: version === '' ? null : version,
			metadata: own('metadata') || '{}',
		});
	}

	/** Move a shape to `geo`, on the undo stack. */
	private _moveShape(index: number, geo: GeometryUpdate): void {
		const id = this._idAt(index);
		if (id === null) return;
		const before = this._geoEdits.get(index) ?? this._tableGeometry(index);
		this._pushUndo({ kind: 'geometry', id, before, after: geo });
		this._geoEdits.set(index, geo);
	}

	/** Forward a key to the engine's active tool — polygon/brush Enter-commit,
	 *  Escape-cancel, Backspace vertex-undo (the shell routes these while drawing). */
	forwardToolKey(key: string): void {
		this.ctx?.interaction.handleKeyDown(key);
	}

	/** Queue a new row for Save AND render it optimistically — append AT THE END
	 *  (index = numRows, so the index-keyed overlay/selection stay valid), re-render the
	 *  WebGPU canvas, re-apply pending field patches (sync re-materializes caches). */
	private _appendInsert(row: InsertRow): number {
		return this._appendInserts([row])[0] ?? -1;
	}

	/** Queue drawn rows for Save, each on the undo stack, appended to the table as one batch: their indices. */
	private _appendInserts(rows: readonly InsertRow[]): number[] {
		if (!this.editing) return rows.map(() => -1);
		for (const row of rows)
			this._pushUndo({ kind: 'presence', id: row.id, row, links: [], present: true });
		const indices = this._appendRows(rows);
		this._reveal(rows, []);
		return indices;
	}

	/** Show the shapes just drawn or put back, and those just given another class, group or kind (`edits`), where a hidden
	 *  class, layer or kind of shape, or a part switched off, would leave them out of the picture or the time strip: what a person works on
	 *  does not vanish under their hands. A row whose status or source changed is not: hiding what is kept is a way to work
	 *  through the rest. */
	private _reveal(
		rows: readonly InsertRow[],
		edits: readonly { id: string; field: string; value: string }[],
	): void {
		const drawn = rows.filter((row) => hideable(row.shape_type));
		const given = (field: string) =>
			edits.filter((e) => e.field === field && hideable(this._shapeOf(e.id))).map((e) => e.value);
		this.showClasses([...drawn.map((row) => row.label), ...given('label')]);
		const layers = drawn.map((row) => layerOf(row, this.groupByColumn));
		if (this.groupByColumn === 'group') layers.push(...given('group'));
		for (const name of new Set(layers))
			if (this._layerLooks.get(name)?.hidden) this.toggleLayer(name);
		for (const shape of new Set([...drawn.map((row) => row.shape_type), ...given('shape_type')]))
			labelLook.show(shape);
	}

	/** The kind of shape the row of an id is now; empty where there is none. */
	private _shapeOf(id: string): string {
		const index = this._indexOf(id);
		if (this.table === null || index === undefined) return '';
		return effectiveField(this.table, this._overrides, 'shape_type', index) ?? '';
	}

	/** Show what undoing or redoing `op` put on the item, or gave another class or shape. */
	private _revealFrom(op: UndoOp, direction: 'undo' | 'redo'): void {
		const steps = leaves(op, direction);
		this._reveal(
			steps.flatMap((step) =>
				step.kind === 'presence' && step.present === (direction === 'redo') ? [step.row] : [],
			),
			steps.flatMap((step) =>
				step.kind === 'field'
					? [
							{
								id: step.id,
								field: step.field,
								value: direction === 'undo' ? step.before : step.after,
							},
						]
					: [],
			),
		);
	}

	/** Append a drawn row, off the undo stack: the one append an edit, an undo and a pending edit put back share. */
	private _append(row: InsertRow): number {
		return this._appendRows([row])[0] ?? -1;
	}

	/** Append drawn rows, off the undo stack, as one batch of the table: their indices, or -1 for each while there is no
	 *  table, where a row has no index until one is loaded (and the rows kept are drawn on it). */
	private _appendRows(rows: readonly InsertRow[]): number[] {
		if (rows.length === 0) return [];
		for (const row of rows) this._inserts.set(row.id, row);
		const t = this.table;
		if (t === null) {
			this.count = this._inserts.size;
			this._tracksChanged();
			return rows.map(() => -1);
		}
		const from = t.numRows;
		// Grow the row table so the review sidebar (and temporal lane) see the new rows at
		// once; when a canvas is attached, feed it the grown table too (re-render +
		// re-apply pending field patches — sync re-materializes caches).
		const next = t.concat(buildBatchTable(t.schema, rows as unknown as Record<string, unknown>[]));
		// The ids read of the table it grew from hold for it, the new rows' beside them: not read again per row drawn.
		if (this._ids?.table === t) {
			const at = this._ids.at;
			rows.forEach((row, k) => at.set(row.id, from + k));
			this._ids = { table: next, at };
		}
		// An insert APPENDS, so existing row indices are unchanged and the delete overlay stays
		// valid across this swap — unlike _reload(), which renumbers and must clear it.
		this.ctx?.shapes.load(next);
		this.table = next;
		this.count = next.numRows;
		this._tableGrew();
		this._tracksChanged();
		return rows.map((_, k) => from + k);
	}

	/** Map a committed engine shape → the queued insert row (backend NewAnnotation). */
	private _buildInsert(shape: CommitShape): InsertRow {
		// On a video a drawn box is the first keyframe of a new track at the playhead; any other shape is pinned to the
		// one frame it was drawn on (`#lib/labels/tracks.ts`).
		const pinned = this._moment(this.timeCursor, this.timeCursor);
		const temporal = !this.trackMode
			? {}
			: shape.type === 'rect'
				? { group: newTrackId(), ...pinned }
				: pinned;
		return makeInsertRow({
			...temporal,
			// ONE seam into the SERVICE vocabulary (`bbox`, `keypoint`, `polyline`): the names the
			// draft's submit check accepts, whatever the engine's tools call their shapes.
			shape_type: canonicalShapeType(shape.type) ?? shape.type,
			x: shape.x,
			y: shape.y,
			width: shape.width,
			height: shape.height,
			rotation: shape.rotation ?? 0,
			polygon: shape.polygon ?? [],
			mask: shape.mask ?? '',
			mask_height: shape.maskHeight ?? null,
			mask_width: shape.maskWidth ?? null,
		});
	}
	/** Why the selection cannot be made a polygon now, in words, or null when it can: only a box has corners to take one
	 *  from, a film's track is a box at every keyframe, and the submit refuses a polygon of a class that takes none
	 *  (`validate_against_ontology`). */
	readonly unconvertible = $derived.by<string | null>(() => {
		if (this.held !== null) return this.held;
		const row = this.selected;
		if (row?.shape !== 'bbox') return 'select a box first';
		if (this.selectedTrack !== null) return 'a track is made of boxes';
		const takers = classesFor(this.classDefs, 'polygon');
		if (this.classDefs.length > 0 && takers.length === 0)
			return 'no class of this task takes a polygon';
		const its = (c: ClassDef) => c.name === row.label;
		if (this.classDefs.some(its) && !takers.some(its))
			return `the class ${row.label} takes no polygon`;
		return null;
	});

	/** Make the selected box a polygon of its corners, as one action on the undo stack. Nothing while a shape is being
	 *  drawn or dragged, or where it cannot be done (`unconvertible`). */
	convertToPolygon(): void {
		const index = this.selectedIndex;
		if (index === null || this.unconvertible !== null || this.gesturing()) return;
		this._group(() => {
			if (this.updateField(index, 'shape_type', 'polygon'))
				this.ctx?.interaction.convertToPolygon();
		});
	}

	// ── inline field edits (canvas + overlay) + undo/redo ──
	/** Set a field of row `index`, on the undo stack; whether it changed anything (a refused edit and a value the row
	 *  already holds change nothing), so an action over many rows counts what it did. */
	updateField(index: number, field: EditableField, value: string): boolean {
		if (this._refusesEdit(index)) return false;
		const t = this.table;
		if (!t) return false;
		const before = effectiveField(t, this._overrides, field, index) ?? '';
		if (before === value) return false;
		// A TEXT edit shifts the text under every span anchored to this row: they are re-anchored in the same action, so
		// an undo puts the text and the spans back together.
		const id = this._idAt(index);
		if (id === null) return false;
		this._group(() => {
			this._pushUndo({ kind: 'field', id, field, before, after: value });
			this._setField(index, field, value);
			if (field === 'text') this._remapChildSpans(id, before, value);
			if (field === 'label') this._keepAttributesOf(index, value);
		});
		this._reveal([], [{ id, field, value }]);
		return true;
	}

	/** Row `index` is of class `label` now: a value of an attribute another class of the task declares and this one does
	 *  not, or that this one could not hold, goes, since nothing would show it and it would be published. A class that
	 *  declares any takes no other, as its submit is held to; under one that declares none, what no class declares
	 *  (where an import says the row came from) is left. */
	private _keepAttributesOf(index: number, label: string): void {
		const metadata = this._metadataOf(index);
		if (metadata === null || !this.classDefs.some((c) => c.name === label)) return;
		const declared = new Set(
			Object.values(this.classAttributes).flatMap((specs) => specs.map((a) => a.name)),
		);
		const specs = new Map(this.attributesFor(label).map((a) => [a.name, a]));
		const values = this.rowAttributes(index);
		const kept = Object.entries(metadata).filter(([name]) => {
			const spec = specs.get(name);
			return spec === undefined
				? specs.size === 0 && !declared.has(name)
				: attributeFault(spec, values[name]!) === null;
		});
		if (kept.length < Object.keys(metadata).length)
			this.updateField(index, 'metadata', JSON.stringify(Object.fromEntries(kept)));
	}

	/** Re-anchor `parentIndex`'s child spans for an `oldText → newText` edit: shifted/stretched
	 *  spans land on the span-edit overlay (display + Save channel in one); spans whose anchored
	 *  text was edited away are DELETED rather than guessed at. Insert rows additionally update
	 *  their own pending payload — their ids are unknown to the server's patch path. */
	private _remapChildSpans(parentId: string, oldText: string, newText: string): void {
		const spans = this.rows
			.filter((r) => r.parentId === parentId && r.charStart != null && r.charStart >= 0)
			.map((r) => ({ id: r.id, index: r.index, start: r.charStart ?? 0, end: r.charEnd ?? 0 }));
		if (spans.length === 0) return;
		// Each span is one of `spans`, read from the rows above and keyed by its index: none is looked up in the rows
		// again, which a removal among them would build anew.
		const byIndex = new Map(spans.map((sp) => [sp.index, sp]));
		for (const s of remapSpans(oldText, newText, spans)) {
			const original = byIndex.get(s.index);
			if (!original) continue;
			if (s.start === null || s.end === null) {
				// The span follows its line's edit, which was already allowed: removed outright, as the edit's own part, and
				// not through `deleteRow`, which would ask the edit again of the span and could refuse one half of it.
				if (!this._present(original.id)) continue;
				this._pushUndo({
					kind: 'presence',
					id: original.id,
					row: this._rowNow(s.index),
					links: this.linksFor(original.id),
					present: false,
				});
				this._remove(original.id);
				if (this.selectedIndex === s.index) this.select(null);
				continue;
			}
			if (original.start === s.start && original.end === s.end) continue;
			this._setSpan(s.index, { char_start: s.start, char_end: s.end });
		}
	}

	/** Move a span's edges, on the undo stack: the offset overlay (display and the save's `spans` channel), and the
	 *  pending insert's own offsets for a span drawn since the last save. */
	private _setSpan(index: number, range: SpanRange): void {
		const id = this._idAt(index);
		if (id === null) return;
		this._pushUndo({
			kind: 'span',
			id,
			before: this._spanEdits.get(index) ?? this._tableSpan(index),
			after: range,
		});
		this._spanEdits.set(index, range);
		this._patchInsertRow(index, range);
	}

	/** A row's own offsets from the table, before any pending edit. */
	private _tableSpan(index: number): { char_start: number; char_end: number } {
		const at = (field: string): number => {
			const v = this.table?.getChild(field)?.get(index);
			return typeof v === 'number' ? v : -1;
		};
		return { char_start: at('char_start'), char_end: at('char_end') };
	}

	/** Keep a pending insert's own fields in step with an overlay: an insert's row is what its save sends. */
	private _patchInsertRow(index: number, fields: Partial<InsertRow>): void {
		const id = this.table ? rawField(this.table, 'id', index) : null;
		const drawn = id === null ? undefined : this._inserts.get(id);
		if (id !== null && drawn !== undefined) this._inserts.set(id, { ...drawn, ...fields });
	}

	// ── text spans ──────────────────────────────────────────────────────────────────────────────────────────────────

	private _textSelection = $state<{
		line: { id: string } | { text: string };
		start: number;
		end: number;
	} | null>(null);
	/** Text the person has selected in a line, which a class key labels as a new span while the item is being edited; null
	 *  when none is. A line that is a row is held by its annotation id, since a save's reload renumbers the rows: the
	 *  selection is gone with its row. */
	get textSelection(): { line: number | { text: string }; start: number; end: number } | null {
		const chosen = this._textSelection;
		if (chosen === null) return null;
		if (!('id' in chosen.line)) return { ...chosen, line: chosen.line };
		const index = this._indexOf(chosen.line.id);
		return index === undefined || !this._present(chosen.line.id)
			? null
			: { ...chosen, line: index };
	}
	set textSelection(next: { line: number | { text: string }; start: number; end: number } | null) {
		if (next === null || typeof next.line !== 'number') {
			this._textSelection = next === null ? null : { ...next, line: next.line as { text: string } };
			return;
		}
		const id = this._idAt(next.line);
		this._textSelection = id === null ? null : { ...next, line: { id } };
	}

	/** The row holding the item's own text, writing one when no row holds it yet (an item whose text is its dataset
	 *  row's, before anything was labelled in it). Its index. */
	ensureDocument(text: string): number {
		const held = this.rows.find(isItemText);
		if (held) return held.index;
		return this._appendInsert(
			makeInsertRow({ shape_type: 'text', text, source: 'dataset', status: 'accepted' }),
		);
	}

	/**
	 * A span over `start`..`end` of a line's text, labelled `label` or, without one, with the class picker opened on it.
	 * `line` is the row holding the text, or the item's own text when no row holds it yet (written with the span, as one
	 * action). Refused rather than clamped when the range is not inside the text: a clamped span is a range nobody asked
	 * for. Its index, or -1.
	 *
	 * The span stores its offsets and, beside them, the text they cover, so the row reads sensibly in a list; the offsets
	 * are what count, since a word can repeat within a line.
	 */
	addTextSpan(line: number | { text: string }, start: number, end: number, label?: string): number {
		if (!this.editing) return -1;
		const text =
			typeof line === 'number' ? (this.rows.find((r) => r.index === line)?.text ?? '') : line.text;
		if (start < 0 || end <= start || end > pointLength(text)) return -1;
		const index = this._group(() => {
			const parent = typeof line === 'number' ? line : this.ensureDocument(line.text);
			const parentId = this.rows.find((r) => r.index === parent)?.id;
			if (parentId === undefined) return -1;
			return this._appendInsert(
				makeInsertRow({
					shape_type: 'text',
					parent_id: parentId,
					char_start: start,
					char_end: end,
					text: pointSlice(text, start, end),
					label: label ?? '',
				}),
			);
		});
		if (index >= 0) {
			if (label === undefined) this.openPicker(index, 'drawn');
			else {
				this.lastClass = label;
				this._selectRow(index);
				this.notice = { tone: 'success', text: `Labeled “${label}”`, of: 'edit' };
			}
		}
		return index;
	}

	/** Move an edge of the selected span by `delta` characters (its keys); true when the selection is a span. */
	nudgeSpan(edge: 'start' | 'end', delta: number): boolean {
		const row = this.selected;
		if (
			!row ||
			row.shape !== 'text' ||
			!row.parentId ||
			row.charStart === null ||
			row.charEnd === null
		)
			return false;
		const start = edge === 'start' ? row.charStart + delta : row.charStart;
		const end = edge === 'end' ? row.charEnd + delta : row.charEnd;
		if (end > start) this.resizeSpan(row.index, start, end);
		return true;
	}

	/** Move a span's edges to `start`..`end` of its line, on the undo stack; refused outside the line. */
	resizeSpan(index: number, start: number, end: number): void {
		if (!this.editing) return;
		const row = this.rows.find((r) => r.index === index);
		const parent = row ? this.rows.find((r) => r.id === row.parentId) : undefined;
		if (!row || !parent || start < 0 || end <= start || end > pointLength(parent.text)) return;
		if (row.charStart === start && row.charEnd === end) return;
		// Asked before anything moves: a refused edit leaves the span's edges as they were, not moved under its old text.
		if (this._refusesEdit(index)) return;
		this._group(() => {
			this._setSpan(index, { char_start: start, char_end: end });
			this.updateField(index, 'text', pointSlice(parent.text, start, end));
		});
	}
	/** Set row `index`'s status; whether it changed (a refused edit, or the status it already had, changes nothing). */
	setStatus(index: number, status: string): boolean {
		// A proposal is a model's: a row no model made never becomes one (the annotator refuses the edit).
		if (
			status === 'prediction' &&
			!this.rows.find((r) => r.index === index)?.source.startsWith('model:')
		)
			return false;
		// Manual mode = ONE instance of the LabelOp abstraction (human · verdict ·
		// interactive · one). Routing through apply() proves the annotator isn't
		// coupled to the review flow — a model/batch producer slots into the same seam.
		const outcome = this.apply({
			target: { level: 'one', index },
			producer: 'human',
			op: 'verdict',
			execution: 'interactive',
			payload: { fields: { status } },
		});
		return outcome.status === 'applied' && outcome.deltas.length > 0;
	}

	/** Set a label on the selection — one annotation, or the whole picked multi-select
	 *  (Label Studio's "apply to selection"). Flows through the same LabelOp seam. */
	applyLabel(label: string): void {
		const picked = [...this.selectedSet];
		const target: Selection =
			picked.length > 1
				? { level: 'picked', indices: picked }
				: this.selectedIndex != null
					? { level: 'one', index: this.selectedIndex }
					: { level: 'picked', indices: [] };
		const asked = this._resolveInteractive(target);
		const locked = this._lockedNames(asked);
		const outcome = this.apply({
			target,
			producer: 'human',
			op: 'set',
			execution: 'interactive',
			payload: { fields: { label } },
		});
		if (outcome.status !== 'applied' || asked.length === 0) return;
		// The rows relabel in place; the live region says how many changed, and why the others did not.
		const changed = new Set(outcome.deltas.map((d) => d.index)).size;
		this._bulkNotice(
			`Labeled ${counted(changed, 'annotation')} “${label}”`,
			(k) => `Labeled ${k} of ${asked.length} “${label}”`,
			asked.length - changed,
			asked.length,
			locked,
		);
	}

	/** The locked tracks among rows `indices`, by the names they have before an action changes any: an edit of each of
	 *  their rows is refused (`_refusesEdit`), and a relabel of the others can renumber them. */
	private _lockedNames(indices: readonly number[]): string[] {
		const names = new Set<string>();
		for (const i of indices) {
			const group = this._lockedGroup(i);
			if (group !== null) names.add(this.trackName(group));
		}
		return [...names];
	}

	/** Say what an action over `total` rows did: `all` when every row changed, else `some` of how many did, with why
	 *  the rest did not (each locked track by `locked`, its name before the action, or how many were left as they
	 *  were). The refusals the action's own rows said are summed up here, never covered by a success that did not
	 *  happen. */
	private _bulkNotice(
		all: string,
		some: (changed: number) => string,
		untouched: number,
		total: number,
		locked: readonly string[],
	): void {
		if (untouched === 0) {
			this.notice = { tone: 'success', text: all, of: 'edit' };
			return;
		}
		const named =
			locked.length === 1 ? locked[0] : `${locked.slice(0, -1).join(', ')} and ${locked.at(-1)}`;
		const why =
			locked.length === 0
				? `${untouched} unchanged`
				: `${named} ${locked.length === 1 ? 'is' : 'are'} locked`;
		this.notice = {
			tone: locked.length > 0 ? 'error' : 'success',
			text: `${some(total - untouched)}: ${why}`,
			of: 'edit',
		};
	}

	// ── review-queue navigation (accept-and-advance — the throughput loop) ──
	/** Move the selection by ±1 within the review queue (clamped). */
	selectQueueRelative(delta: number): void {
		const q = this.reviewQueue;
		if (!q.length) return;
		const pos = this.queuePos.at - 1; // queuePos is 1-based; -1 ⇒ nothing selected
		const target = pos < 0 ? 0 : Math.min(Math.max(pos + delta, 0), q.length - 1);
		const row = q[target];
		if (row) this.pick(row.index);
	}
	next(): void {
		this.selectQueueRelative(1);
	}
	prev(): void {
		this.selectQueueRelative(-1);
	}
	/** Set the selection's status, then advance to the next item still needing review
	 *  (the next prediction in queue order), else the next row — the review loop. */
	acceptAndAdvance(status: string): void {
		const i = this.selectedIndex;
		if (i == null || !this.editing) return;
		const q = this.reviewQueue; // capture pre-change order (the row re-sorts after)
		const pos = q.findIndex((r) => r.index === i);
		const changed = this.setStatus(i, status);
		// What the verdict did, said in place of whatever the live region said before (an assist's answer, a save); a
		// verdict refused keeps the refusal said.
		if (changed && (status === 'accepted' || status === 'rejected'))
			this.notice = {
				tone: 'success',
				text: status === 'rejected' ? 'Rejected: it is not published' : 'Kept',
				of: 'edit',
			};
		const rest = pos < 0 ? q : q.slice(pos + 1);
		const nextRow = rest.find((r) => r.status === 'prediction') ?? rest[0];
		if (nextRow) this.pick(nextRow.index);
		else this.select(null);
	}

	// ── the write-plane seam: dispatch a LabelOp (all 3 modes flow through here) ──
	apply(op: LabelOp): LabelOutcome {
		const spec = PRODUCERS[op.producer];
		if (!spec) return { status: 'unsupported', reason: `unknown producer '${op.producer}'` };

		// A batch op runs a deriver over a corpus selection, on the annotator's jobs door, which is a
		// service-to-service door and never published to browsers: the canvas starts no batch op.
		if (op.execution === 'batch') {
			return { status: 'unsupported', reason: 'a batch op is not run from the canvas' };
		}

		// Interactive + human = the manual review path (real, local-first → Save).
		if (spec.kind === 'human' && (op.op === 'set' || op.op === 'verdict')) {
			const fields = op.payload.fields ?? {};
			const deltas: LabelDelta[] = [];
			// One action, one undo, however many rows it is applied to.
			this._group(() => {
				for (const index of this._resolveInteractive(op.target)) {
					let changed = false;
					for (const [field, value] of Object.entries(fields)) {
						if (this.updateField(index, field as EditableField, value)) changed = true;
					}
					// A delta is what the op did: a row it was refused on, or that already held the value, has none.
					if (changed) deltas.push({ index, fields });
				}
			});
			return { status: 'applied', deltas };
		}

		// An interactive model producer (assist) has no transport on this canvas.
		return {
			status: 'unsupported',
			reason: `interactive ${spec.kind} '${spec.name}' not wired yet`,
		};
	}

	/** Resolve an interactive (annotation-level) Selection to engine row indices.
	 *  Chunk-level selections are corpus-scale (batch), so client-side they fall back
	 *  to the current canvas selection. */
	private _resolveInteractive(sel: Selection): number[] {
		switch (sel.level) {
			case 'one':
				return [sel.index];
			case 'picked':
				return sel.indices;
			default:
				return [...this.selectedSet];
		}
	}

	/** Counts every edit, undo and redo: what the autosave's debounce restarts on, so it waits from the LAST edit. */
	edits = $state(0);

	/** Ops pushed while a group is being made (`_group`), which go on the stack as one. */
	private _collecting: UndoOp[] | null = null;

	/** What was refused or lost before the person's next act (an edit, a save, a submit) has been read, and is over; how
	 *  unsaved work stands is not (`of: 'save'`). */
	refusalRead(): void {
		if (this.notice?.tone === 'error' && this.notice.of !== 'save') this.notice = null;
	}

	/** An edit was made: it goes on the stack, and what was undone can no longer be redone. A refusal or a loss said before
	 *  it has been read by then and is over; what an action over several rows left undone it says once it is done
	 *  (`_bulkNotice`). */
	private _pushUndo(op: UndoOp): void {
		if (this._collecting !== null) {
			this._collecting.push(op);
			return;
		}
		this.refusalRead();
		this._undo = [...this._undo, op];
		this._redo = [];
		this.edits += 1;
	}

	/** Run `make`, its edits one action on the undo stack. Nested, the inner edits join the outer action. */
	private _group<T>(make: () => T): T {
		if (this._collecting !== null) return make();
		const ops: UndoOp[] = [];
		this._collecting = ops;
		try {
			return this._batch(make);
		} finally {
			this._collecting = null;
			if (ops.length === 1 && ops[0]) this._pushUndo(ops[0]);
			else if (ops.length > 1) this._pushUndo({ kind: 'group', ops });
		}
	}

	/** The canvas work the edits of an action under way ask for (`_batch`), done once when it ends: the layer read
	 *  again, the tracks and the links handed over. Null outside an action. */
	private _deferred: { shapes: boolean; grown: boolean; tracks: boolean; links: boolean } | null =
		null;

	/** Run `make` as one action on the canvas: what its edits ask of the layer, the tracks and the links is done once
	 *  when it ends, so an action over thousands of shapes reads its own rows once rather than the table once per shape.
	 *  Nested, the inner edits join the outer action. */
	private _batch<T>(make: () => T): T {
		if (this._deferred !== null) return make();
		const deferred = { shapes: false, grown: false, tracks: false, links: false };
		this._deferred = deferred;
		try {
			return make();
		} finally {
			this._deferred = null;
			if (deferred.shapes || deferred.grown) this.ctx?.shapes.sync();
			if (deferred.tracks) this._syncTracks();
			if (deferred.links) this._pushLinksToCanvas();
		}
	}

	/** The layer is to read what the overlays changed: now, or when the action under way ends. */
	private _shapesChanged(): void {
		if (this._deferred !== null) this._deferred.shapes = true;
		else this.ctx?.shapes.sync();
	}

	/** The table grew under the layer: it reads the rows appended now, or when the action under way ends. */
	private _tableGrew(): void {
		if (this._deferred !== null) this._deferred.grown = true;
		else this.ctx?.shapes.sync();
	}

	/** Have the layer read the rows the action under way appended, if it has not yet. */
	private _syncGrowth(): void {
		if (this._deferred?.grown !== true) return;
		this._deferred.grown = false;
		this.ctx?.shapes.sync();
	}

	/** The tracks are to be handed to the canvas again: now, or when the action under way ends. */
	private _tracksChanged(): void {
		if (this._deferred !== null) this._deferred.tracks = true;
		else this._syncTracks();
	}

	/** The links are to be pushed to the canvas again: now, or when the action under way ends. */
	private _linksChanged(): void {
		if (this._deferred !== null) this._deferred.links = true;
		else this._pushLinksToCanvas();
	}

	/**
	 * Revert the last action — field edit, draw, delete or geometry drag alike, saved or not: a step whose change a save
	 * already carried is undone on the canvas, and the next save sends its other side.
	 *
	 * Refused when the item no longer reads what the step left (another person's save changed or removed its shape
	 * since): undoing it would overwrite their change. The step is then dropped, said, and the next undo goes on to the
	 * one before it.
	 */
	undo(): void {
		const op = this._undo.at(-1);
		if (!op || !this.editing) return;
		this._undo = this._undo.slice(0, -1);
		const refusal = this._refusal(op, 'undo');
		if (refusal !== null) {
			this.notice = { tone: 'error', text: refusal };
			return;
		}
		const was = this._load();
		const surely = this._insertsPast(op, 'undo');
		if (surely !== null) {
			this.notice = { tone: 'error', text: `Not undone: ${surely}` };
			return;
		}
		this._apply(op, 'undo');
		const over = this._overCaps(was);
		if (over !== null) {
			this._apply(op, 'redo');
			this.notice = { tone: 'error', text: `Not undone: ${over}` };
			return;
		}
		this._redo = [...this._redo, op];
		this.edits += 1;
		this._revealFrom(op, 'undo');
		this._outcomeOver();
	}

	/** Re-apply the last undone action, refused as an undo is when the item changed under it since. */
	redo(): void {
		const op = this._redo.at(-1);
		if (!op || !this.editing) return;
		this._redo = this._redo.slice(0, -1);
		const refusal = this._refusal(op, 'redo');
		if (refusal !== null) {
			this.notice = { tone: 'error', text: refusal };
			return;
		}
		const was = this._load();
		const surely = this._insertsPast(op, 'redo');
		if (surely !== null) {
			this.notice = { tone: 'error', text: `Not redone: ${surely}` };
			return;
		}
		this._apply(op, 'redo');
		const over = this._overCaps(was);
		if (over !== null) {
			this._apply(op, 'undo');
			this.notice = { tone: 'error', text: `Not redone: ${over}` };
			return;
		}
		this._undo = [...this._undo, op];
		this.edits += 1;
		this._revealFrom(op, 'redo');
		this._outcomeOver();
	}

	/** What an edit did ("Labeled “letter”") is no longer said once that edit was undone or its shape removed. */
	private _outcomeOver(): void {
		if (this.notice?.of === 'edit') this.notice = null;
	}

	/** Why `op` would put more new shapes in one save than a save takes, judged before it is applied (drawing thousands
	 *  of shapes to take them away again costs seconds); null when it may fit, which `_overCaps` then judges. */
	private _insertsPast(op: UndoOp, direction: 'undo' | 'redo'): string | null {
		let drawn = this._payload?.inserts.length ?? 0;
		for (const step of leaves(op, direction)) {
			if (step.kind !== 'presence') continue;
			const shown = step.present === (direction === 'redo');
			if (shown && this._indexOf(step.id) === undefined) drawn += 1;
			else if (!shown && this._inserts.has(step.id)) drawn -= 1;
		}
		return drawn > MAX_SAVE_ROWS
			? `it would put ${drawn.toLocaleString('en')} shapes in one save, and a save takes at most ${MAX_SAVE_ROWS.toLocaleString('en')}. It was left as it is.`
			: null;
	}

	/** How many rows a save would name now, and how many shapes the item shows. */
	private _load(): { rows: number; shapes: number } {
		const p = this._payload;
		const rows =
			p === null
				? 0
				: p.edits.length +
					p.inserts.length +
					p.geometry.length +
					p.temporal.length +
					p.spans.length +
					p.deletes.length;
		return { rows, shapes: this.rows.length };
	}

	/** What of the annotator's bounds the unsaved edits pass (`annotator.annotations.schema.MAX_SAVE_ROWS`, the draft's
	 *  `MAX_DRAFT_SHAPES`, the service's 16 MiB body), in words, or null when one save can carry them. An undo or a
	 *  redo that would pass one is taken back at once and dropped: a save of it would be refused every time. The draft's
	 *  8 MiB is the annotator's alone to judge, and a save past it is refused naming the bound, with the edits kept. */
	private _overCaps(was: { rows: number; shapes: number }): string | null {
		const payload = this._payload;
		if (payload === null) return null;
		const { rows, shapes } = this._load();
		const count = (n: number) => n.toLocaleString('en');
		// A step that adds nothing to what already passes a bound is let through: undoing the action that passed it is
		// how the person comes back under it.
		if (rows > MAX_SAVE_ROWS && rows > was.rows)
			return `it would put ${count(rows)} shapes in one save, and a save takes at most ${count(MAX_SAVE_ROWS)}. It was left as it is.`;
		if (shapes > MAX_DRAFT_SHAPES && shapes > was.shapes)
			return `the item would hold ${count(shapes)} shapes, and it holds at most ${count(MAX_DRAFT_SHAPES)}. It was left as it is.`;
		// The body is measured only where it may come near the bound: a few thousand rows of a few hundred bytes each.
		if (rows > 1000 && rows > was.rows && new Blob([JSON.stringify(payload)]).size > MAX_SAVE_BYTES)
			return `its save would be larger than the ${MAX_SAVE_BYTES / 2 ** 20} MiB one save may be. It was left as it is.`;
		return null;
	}

	/** Why `op` cannot be undone (or redone) now, or null when it can: the item changed under it since (`_reads`), or it
	 *  would take a saved shape's time away, which no save can (the annotator moves a time, never removes one). */
	private _refusal(op: UndoOp, direction: 'undo' | 'redo'): string | null {
		if (!this._reads(op, direction)) return direction === 'undo' ? UNDO_CHANGED : REDO_CHANGED;
		const side = direction === 'undo' ? 'before' : 'after';
		const timeless = leaves(op, direction).some((step) => {
			if (step.kind !== 'temporal' || step[side] !== null) return false;
			const index = this._indexOf(step.id);
			return index !== undefined && index < this._readRows && this._tableTime(index) !== null;
		});
		return timeless ? TIME_KEPT : null;
	}

	/** Whether the item reads now what `op` must find to be undone or redone (`expectations`). */
	private _reads(op: UndoOp, direction: 'undo' | 'redo'): boolean {
		return expectations(op, direction).every((e) => this._holds(e));
	}

	private _holds(e: Expectation): boolean {
		if (e.kind === 'link')
			return this.links.some((l) => linkKey(l) === linkKey(e.link)) === e.present;
		if (e.kind === 'present') return this._present(e.id) === e.present;
		const index = this._indexOf(e.id);
		if (index === undefined || !this._present(e.id)) return false;
		switch (e.kind) {
			case 'row':
				return sameRow(this._rowNow(index), e.row);
			case 'field':
				return sameFieldValue(
					e.field,
					effectiveField(this.table!, this._overrides, e.field, index) ?? '',
					e.value,
				);
			case 'geometry':
				return sameGeometry(this._geoEdits.get(index) ?? this._tableGeometry(index), e.value);
			case 'time':
				return sameTime(this._temporalEdits.get(index) ?? this._tableTime(index), e.value);
			case 'span':
				return sameSpan(this._spanEdits.get(index) ?? this._tableSpan(index), e.value);
		}
	}

	/** The ONE reversal path, so undo and redo can never disagree about what an op means: one action, its canvas work
	 *  done once (`_batch`), then the row its last step touched selected. */
	private _apply(op: UndoOp, direction: 'undo' | 'redo'): void {
		const touched = this._batch(() => this._applyStep(op, direction));
		if (touched !== undefined) this._selectRow(touched);
	}

	/** Apply one op, answering the row it leaves to select (null: none), or undefined when it selects nothing. */
	private _applyStep(op: UndoOp, direction: 'undo' | 'redo'): number | null | undefined {
		const labels = this.ctx?.shapes;
		if (op.kind === 'group') {
			const steps = leaves(op, direction);
			let touched: number | null | undefined;
			for (let k = 0; k < steps.length;) {
				// A run of shapes drawn again (the undo of a removal of many) is appended as one.
				const run: PresenceEdit[] = [];
				const ids = new Set<string>();
				for (let step = steps[k]; step !== undefined; step = steps[k]) {
					if (step.kind !== 'presence' || !this._redraws(step, direction) || ids.has(step.id))
						break;
					ids.add(step.id);
					run.push(step);
					k += 1;
				}
				if (run.length > 0) {
					this._redraw(run);
					touched = this._indexOf(run.at(-1)!.id) ?? touched;
					continue;
				}
				touched = this._applyStep(steps[k]!, direction) ?? touched;
				k += 1;
			}
			return touched;
		}
		if (op.kind === 'link') {
			// `created XOR undo` — undoing a creation removes, undoing a deletion restores, and
			// redo is the mirror. One expression rather than four branches that can disagree.
			const present = op.created !== (direction === 'undo');
			const gone = this.links.filter((l) => linkKey(l) !== linkKey(op.link));
			this.links = present ? [...gone, op.link] : gone;
			this._linkRevision += 1;
			this._linksChanged();
			return undefined;
		}
		if (op.kind === 'presence') {
			if (op.present === (direction === 'redo')) this._restore(op.id, op.row, op.links);
			else this._remove(op.id);
			const index = this._indexOf(op.id);
			return index !== undefined && this._present(op.id) ? index : null;
		}
		const index = this._indexOf(op.id);
		if (index === undefined) return undefined;
		switch (op.kind) {
			case 'span': {
				const range = direction === 'undo' ? op.before : op.after;
				this._spanEdits.set(index, range);
				this._patchInsertRow(index, range);
				break;
			}
			case 'field':
				this._setField(index, op.field, direction === 'undo' ? op.before : op.after);
				break;
			case 'temporal': {
				const time = direction === 'undo' ? op.before : op.after;
				if (time === null) this._temporalEdits.delete(index);
				else this._temporalEdits.set(index, time);
				this._patchInsert(index, time ?? this._tableTime(index));
				this._tracksChanged();
				break;
			}
			case 'geometry': {
				const geo = direction === 'undo' ? op.before : op.after;
				this._geoEdits.set(index, geo);
				labels?.setOverride(index, { ...geo, polygon: geo.polygon ?? [] });
				this._shapesChanged();
				if (this.trackMode) this._tracksChanged();
				break;
			}
		}
		return index;
	}

	/** Apply a field value to BOTH the WebGPU canvas (the layer's setFieldOverride →
	 *  re-render) and the sidebar overlay. The single write path for edit/undo/redo. */
	private _setField(index: number, field: EditableField, value: string): void {
		this._overrides.set(`${index}:${field}`, value);
		this._projected.changed(index);
		// A row drawn since the last save travels as an insert, whose own fields are what the save sends: an edit's
		// field overlay names an id the server's patch has no row for yet.
		const id = this.table ? rawField(this.table, 'id', index) : null;
		const drawn = id === null ? undefined : this._inserts.get(id);
		if (id !== null && drawn !== undefined) this._inserts.set(id, { ...drawn, [field]: value });
		// The layer writes a field over the codes of the rows it has read: a row appended in this action is read first.
		this._syncGrowth();
		this.ctx?.shapes.setFieldOverride(index, field, value);
		this._shapesChanged();
	}

	// ── persistence: local-first Save → Lance merge_insert (NOT sync-per-edit) ──

	/** Flush the accumulated field-edit overlay to Lance as ONE atomic version, then
	 *  reload so the display reflects the persisted (merge-reordered) rows. */
	// ── autosave ─────────────────────────────────────────────────────────────────────────────────
	//
	// Deferred until now because it needed a real answer to ONE question: what happens when the save
	// conflicts. A manual save reloads and drops the pending edits — defensible, because the user
	// pressed Save and is told to their face. Doing that on a TIMER would discard work nobody asked
	// to discard, in the background, while they were still typing. So autosave HALTS on a conflict
	// and leaves the edits alone; resolving it is a decision, and decisions belong to the annotator.

	/** Milliseconds of quiet after the last edit before an autosave fires (`/config.json`'s
	 *  `canvas.autosaveIdleSeconds`, set by the page). */
	autosaveIdleMs = 30_000;

	/** Off until a caller starts it — the ad-hoc canvas and the tests must not get a background
	 *  writer they never asked for. */
	autosaveOn = $state(false);
	/** Set when autosave stops itself. Non-null means it will NOT retry until the user saves. */
	autosaveHalted = $state<string | null>(null);
	/** Epoch ms of the last successful save, for the status line. */
	lastSavedAt = $state<number | null>(null);
	private _autosaveTimer: ReturnType<typeof setTimeout> | null = null;

	/** Why the last save the person asked for was not saved, said until a save lands (an autosave's failure halts
	 *  autosave instead, `autosaveHalted`, in its own words). */
	failedSave = $state<string | null>(null);
	/** Whether an autosave waits for its quiet time now: only then does the canvas say one is coming. */
	private _armed = $state(false);
	/** Whether the last save landed after one that stopped (a failed or halted save): the one outcome besides a stop
	 *  that is read out. */
	private _recovered = $state(false);

	/** Where the work stands, as the status bar says it: one sentence, so the canvas can never show two answers at once,
	 *  and whether it is an error (a save stopped, and the person must act). It is shown, never read out: an autosave
	 *  goes from unsaved to saving to saved at every pause, so what is read out is `announce`. */
	readonly saveSaid = $derived.by<{ text: string; error: boolean } | null>(() => {
		if (this.saving) return { text: 'Saving…', error: false };
		if (this.autosaveHalted) return { text: this.autosaveHalted, error: true };
		if (this.failedSave !== null && this.dirty) return { text: this.failedSave, error: true };
		if (this.dirty)
			return {
				text: this._armed ? 'Unsaved changes, autosaving' : 'Unsaved changes',
				error: false,
			};
		if (this.lastSavedAt !== null) return { text: 'Saved', error: false };
		return null;
	});

	/** What the status bar reads out of the work's state: a save that stopped, and the first save that lands after
	 *  one; null for the ordinary unsaved, saving and saved, which every autosave passes through. */
	readonly announce = $derived.by<string | null>(() => {
		const said = this.saveSaid;
		if (said?.error) return said.text;
		if (this._recovered && said?.text === 'Saved') return 'Saved';
		return null;
	});

	/** Begin autosaving. Idempotent; the caller owns the stop. */
	startAutosave(): void {
		this.autosaveOn = true;
	}

	stopAutosave(): void {
		this.autosaveOn = false;
		this._clearAutosaveTimer();
	}

	private _clearAutosaveTimer(): void {
		if (this._autosaveTimer !== null) {
			clearTimeout(this._autosaveTimer);
			this._autosaveTimer = null;
		}
		this._armed = false;
	}

	/** Called by the shell on every edit (`edits`), so the timer restarts from the last one. DEBOUNCED on
	 *  purpose: saving on every keystroke would put a write behind each character of a label, and the
	 *  transport is a whole-payload write guarded by a version — a burst of those is a conflict generator. */
	scheduleAutosave(): void {
		// An edit that leaves nothing unsaved (an undo back to the rows as read) on a canvas behind the work reads it.
		if (this._behind && !this.dirty) void this.catchUp();
		// Unsaved edits: the save a closing page would send is signed ahead.
		if (this.dirty) this.prepareLeaving();
		this._clearAutosaveTimer();
		if (!this.autosaveOn || this.autosaveHalted !== null) return;
		if (!this.canSave) return;
		this._autosaveTimer = setTimeout(() => this._autosaveDue(), this.autosaveIdleMs);
		this._armed = true;
	}

	/** The quiet wait is over. */
	private _autosaveDue(): void {
		this._autosaveTimer = null;
		this._armed = false;
		// A save reloads the rows; one landing while a shape or a region is held would drop the gesture, so it waits
		// for the release (measured on a video: a keyframe dragged across an autosave's reload was lost).
		if (this.gesturing()) {
			this.scheduleAutosave();
			return;
		}
		void this.save({ auto: true });
	}

	/** End the quiet wait now, as if it had passed; true when one was running. The browser suite's hook
	 *  (`./test-hooks.ts`): a test drives the wait rather than sleeping through it. */
	autosaveNow(): boolean {
		if (this._autosaveTimer === null) return false;
		clearTimeout(this._autosaveTimer);
		this._autosaveDue();
		return true;
	}

	/**
	 * The person is leaving the work (the tab hidden or closed): what is unsaved is saved now, as an autosave is, rather
	 * than after the quiet wait. Nothing when the canvas takes no edits or autosave stopped itself: a halted autosave
	 * stays halted, its edits on screen for the person to resolve. `keepalive` lets the save outlive a closing page, as far
	 * as the browser carries a request after it (best effort).
	 */
	saveOnLeaving(opts: { keepalive?: boolean } = {}): Promise<void> {
		if (!this.autosaveOn || this.autosaveHalted !== null || this.readOnly !== null)
			return Promise.resolve();
		if (this._sending !== null) {
			// A save is in flight: what it does not carry goes now, built on the revision it will write, since the page may
			// not live to see its answer. Refused as stale when that save does not land as built, which is as it should be.
			if (opts.keepalive) this._saveAfterInFlight();
			return Promise.resolve();
		}
		if (!this.canSave) return Promise.resolve();
		this._clearAutosaveTimer();
		// Called from the page's `pagehide`, this reaches `fetch` before its first wait, so the request leaves with the
		// page, signed ahead (`prepareLeaving`). A body past the 64 KiB a `keepalive` request may carry goes without it and
		// may not outlive the page: the browser's own prompt before leaving (the shell's `beforeNavigate`) guards that.
		return this.save({ auto: true, keepalive: opts.keepalive });
	}

	/** Sign ahead the credentials of the save a closing page sends (`prepareCredentials`): called when the canvas holds
	 *  unsaved edits and when the tab is hidden, so a `pagehide` that follows finds them. */
	prepareLeaving(): void {
		if (this._saveUrl !== null && this.readOnly === null) void prepareCredentials(this._saveUrl);
	}

	/** Whether the credentials of the save a closing page sends are signed and held (`prepareLeaving`). */
	leavingSigned(): boolean {
		return this._saveUrl !== null && preparedFor(this._saveUrl);
	}

	/** The save in flight: what it carries, the revision of the links it read, and the revision it was built on. */
	private _sending: { sent: PendingEdits; linksSent: number; version: number | null } | null = null;

	/** Send, with `keepalive`, what the save in flight does not carry, on the revision it writes if it lands. */
	private _saveAfterInFlight(): void {
		const sending = this._sending;
		const url = this._saveUrl;
		if (sending === null || url === null || sending.version === null) return;
		const later = this.pendingEdits(sending.sent);
		const links =
			this._linkRevision === sending.linksSent
				? null
				: this.links.filter((l) => this._present(l.from_shape) && this._present(l.to_shape));
		if (isEmpty(later) && links === null) return;
		void saveAnnotations(url, savePayloadOf(later, links, sending.version + 1), {
			keepalive: true,
		}).catch(() => {});
	}

	/** The person came back to the window: rows a landed save could not read again are read now (`_reread`). */
	returned(): void {
		if (this._unreadLater !== null) void this.reread();
		else void this.catchUp();
	}

	/** Whether the temporal canvas holds a region of time under the pointer: it answers while it is open. */
	timeGesture: (() => boolean) | null = null;

	/** Whether a person holds a shape or a region under the pointer now. */
	gesturing(): boolean {
		return this.timeGesture?.() === true || this.ctx?.interaction.gesturing === true;
	}

	/** Called after a save lands. */
	onSaved: (() => void) | null = null;
	/** Called when a save's proposals were accepted by the project's automatic acceptance: the item is no longer held. */
	onLeftHands: (() => void) | null = null;

	/** The save in flight, which another waits for rather than doubling it. */
	private _inFlight: Promise<void> | null = null;

	/** Save what is unsaved. While a save is in flight an autosave is not doubled, and any other save waits for it,
	 *  then saves what is still unsaved. */
	async save(opts: { auto?: boolean; keepalive?: boolean } = {}): Promise<void> {
		if (!opts.auto) this.refusalRead();
		while (this._inFlight !== null) {
			if (opts.auto) return;
			await this._inFlight;
		}
		const run = this._save(opts);
		this._inFlight = run;
		try {
			await run;
		} finally {
			if (this._inFlight === run) this._inFlight = null;
		}
	}

	private async _save(opts: { auto?: boolean; keepalive?: boolean }): Promise<void> {
		const url = this._saveUrl;
		const payload = this._payload;
		if (!url || payload === null) return;
		if (payloadIsEmpty(payload)) return;
		// The links this save carries, by the revision of them it read: a link edited while it is in flight is newer.
		const linksSent = this._linkRevision;
		// What this save carries, by id: an edit made while it is in flight is not in it, and survives it.
		const sent = this._carried(payload);
		this._sending = { sent, linksSent, version: payload.base_version };

		// A save that lands after one that stopped is read out once (`announce`).
		const stopped = this.failedSave !== null || this.autosaveHalted !== null;
		this._recovered = false;
		this.saving = true;
		this.saveError = null;
		// Said where a save got no answer: whether it landed is not known, so it is not said to have failed.
		let unconfirmed: string | null = null;
		try {
			const status = await saveAnnotations(url, payload, { keepalive: opts.keepalive });
			if (status === 'signed-out') {
				// The shell's one prompt offers to sign in again, and the canvas keeps these edits through it.
				this.saveError = 'Your session ended, so nothing was saved. Your edits are still here.';
				this.failedSave = 'Not saved: your session ended. Your edits are still here.';
				return;
			}
			if (status === 'conflict') {
				// What a failed save said is answered here: the conflict's own words say where the work stands now.
				this.failedSave = null;
				if (opts.auto) {
					// HALT rather than reload: a background timer must never discard someone's work while
					// they type. Stop, say so, and leave the edits exactly where they are.
					this.autosaveHalted =
						'Autosave paused: the work changed on the server, save to resolve it';
					this.saveError =
						'Annotations changed on the server. Your edits are still here: press Save to review the conflict.';
					this.notice = { tone: 'error', text: this.saveError, of: 'save' };
					return;
				}
				// The item's work moved under these edits: another person's save, or one of this canvas's own whose answer
				// never came. The rows are read again and the edits put on them by id, still unsaved: the ones the rows
				// already hold have landed and are not sent again, the relations drawn or removed are made on the links
				// read, and what has nothing to land on (an edit of a shape the other save removed, a relation to one) is
				// counted and said. The person sees it all and saves again; autosave stays paused until then.
				this._clearAutosaveTimer();
				let mine = this.pendingEdits();
				const read = await this._reload(
					() => {
						mine = this.pendingEdits();
					},
					{ keepSelection: true },
				);
				if (!read) {
					this.autosaveHalted =
						'Autosave paused: the work changed on the server, save to resolve it';
					this.saveError = CONFLICT_UNREAD;
					this.notice = { tone: 'error', text: this.saveError, of: 'save' };
					return;
				}
				const { edits, gone } = rebased(mine, this._standing());
				this._resetOverlays();
				const lost = notKept(gone, this.applyPending(edits));
				if (this.dirty) {
					this.autosaveHalted =
						'Autosave paused: the work changed on the server, save to resolve it';
					this.saveError = lost ? `${CONFLICT_REBASED} ${lost}` : CONFLICT_REBASED;
					this.notice = { tone: 'error', text: this.saveError, of: 'save' };
				} else {
					// Nothing is left to save, so nothing keeps autosave paused.
					this.autosaveHalted = null;
					this.saveError = null;
					this.notice = lost
						? { tone: 'error', text: `This item was changed elsewhere: it was read again. ${lost}` }
						: { tone: 'success', text: CONFLICT_LANDED };
				}
				return;
			}
			if (typeof status === 'object' && 'unconfirmed' in status) {
				// No answer came, so whether it landed is not known: the edits stay here, unsaved, and the work may have moved
				// past what this canvas read, so it is read again as soon as nothing here is unsaved (`catchUp`).
				this._behind = true;
				unconfirmed = status.unconfirmed;
				throw new Error(status.unconfirmed);
			}
			if (typeof status === 'object') {
				// Confident enough, but refused by the item's ontology as a submit would be: the item stays here.
				this.notice = { tone: 'error', text: `${status.notAccepted}.`, of: 'save' };
			} else if (status === 'accepted' || status === 'check') {
				// The project's automatic acceptance took the model's proposals (ADR 0031): said even after an autosave, since
				// the item left the person's hands.
				this.notice = {
					tone: 'success',
					text:
						status === 'accepted'
							? 'Every proposal met the project’s threshold: the item is accepted by the model.'
							: 'Every proposal met the project’s threshold: the item is accepted by the model, and went to review for a person to check.',
				};
			} else if (this.notice?.of === 'save') {
				// A landing is said by the work's state (`saveSaid`), never by a notice beside it.
				// What was said of the unsaved work is answered by this one landing: it no longer stands.
				this.notice = null;
			}
			// The links this save carried are the server's now; ones edited since stay this canvas's to send.
			this._savedLinkRevision = linksSent;
			// What was edited since this save was sent, read again once the rows are fetched and just before they replace
			// the table: an edit made while the reload was in flight is kept too.
			let later = this.pendingEdits(sent);
			// The selected shape stays selected, at its row in the rows read again: the next handle drag or digit is its. A
			// read that gets no answer is a read refused: the save landed all the same.
			const read = await this._reload(
				() => {
					later = this.pendingEdits(sent);
				},
				{ keepSelection: true },
			).catch(() => false);
			this.lastSavedAt = Date.now();
			if (!read) {
				// The save landed and the rows were refused: what it saved stays on screen, over the rows read before it,
				// and nothing is put on those rows until they are read again (`_reread`).
				const was = this.readOnly;
				this._unreadLater = later;
				this._editability(was);
				this._clearAutosaveTimer();
				this.autosaveHalted = 'Saved, but the item could not be read again: no edits until it is';
				this.failedSave = null;
				this.notice = { tone: 'error', text: UNREAD, of: 'save' };
				this.onSaved?.();
				if (status === 'accepted' || status === 'check') this.onLeftHands?.();
				return;
			}
			this._resetOverlays();
			const lost = notKept(this._gone(later), this.applyPending(later));
			if (lost) this.notice = { tone: 'error', text: `This item was saved. ${lost}` };
			this.lastSavedAt = Date.now();
			this.onSaved?.();
			if (status === 'accepted' || status === 'check') this.onLeftHands?.();
			// A successful save is what clears a halt: a manual one because the conflict has been looked at, an
			// autosave's because the failure it stopped for has passed.
			this.autosaveHalted = null;
			this.failedSave = null;
			this._recovered = stopped;
		} catch (e) {
			this.saveError = e instanceof Error ? e.message : String(e);
			// A transport failure halts autosave too: retrying a broken connection every four seconds
			// buries the real error under a hundred identical messages. The reason is said once, as the work's state.
			if (opts.auto) this.autosaveHalted = `Autosave paused: ${this.saveError}`;
			else this.failedSave = unconfirmed ?? `Not saved: ${this.saveError}`;
		} finally {
			this._sending = null;
			this.saving = false;
			if (this._remoteWaiting !== undefined) {
				// A change told of while this save was in flight is judged now, against the version the save left.
				const revision = this._remoteWaiting;
				this._remoteWaiting = undefined;
				void this.remoteChange(revision);
			}
		}
	}

	// ── another person's save (live updates, ADR 0040) ──────────────────────────────────────────────────────────────

	/** A change told of while a save was in flight (its revision, or null for "look"), judged when the save settles. */
	private _remoteWaiting: number | null | undefined = undefined;

	/**
	 * The item's work was saved elsewhere (another person, or this one in another tab): `revision` is where its draft
	 * stands, or null to look (the reader came back to the window while live updates were stopped).
	 *
	 * A revision this canvas already holds is its own save, and nothing happens. With no unsaved edit the rows are read
	 * again, so the other save appears. WITH UNSAVED EDITS NOTHING IS READ AGAIN AND NOTHING IS DROPPED: the edits stay
	 * as they are, autosave pauses, since its save would be refused as stale, and the canvas says the item changed; what
	 * happens to the edits is the person's choice, made at Save (the stale-version answer of `save`).
	 */
	async remoteChange(revision: number | null): Promise<void> {
		const url = this._saveUrl;
		if (!this.mayRead || !url || this._version === null) return;
		if (this._reading !== null) {
			// One read at a time: a second answer landing after an edit made between them would put the rows of before it
			// back. A change told of while one is in flight is judged once it is in.
			await this._reading;
			return revision === null ? undefined : this.remoteChange(revision);
		}
		if (this._unreadLater !== null && !this.saving) return this._readOnce(() => this._reread());
		if (revision !== null && revision <= this._version) return;
		if (this.saving) {
			this._remoteWaiting = revision;
			return;
		}
		if (this.dirty || this.gesturing()) {
			if (revision === null) {
				const now = await this._readNow(url);
				if (!now.ok || this._version === null || now.data.version <= this._version) return;
			}
			if (!this.dirty && !this.gesturing()) return this.remoteChange(revision);
			// Behind the work, which is read again as soon as nothing here is unsaved (`catchUp`).
			this._behind = true;
			this._clearAutosaveTimer();
			this.autosaveHalted = 'Autosave paused: the work changed on the server, save to resolve it';
			this.saveError = CONFLICT_HELD;
			this.notice = { tone: 'error', text: this.saveError, of: 'save' };
			return;
		}
		return this._readOnce(() => this._refresh());
	}

	/** Read the rows again where the work moved past this canvas's revision, and put on them what is unsaved here. */
	private async _refresh(): Promise<void> {
		const held = this._version;
		try {
			// An edit made while the rows are fetched is kept, as a save's reload keeps one. Rows that did not move are
			// left as they are, and the selected shape stays selected while the changed rows still hold it.
			let later = this.pendingEdits();
			const read = await this._reload(
				() => {
					later = this.pendingEdits();
				},
				{ keepSelection: true, onlyNewer: true },
			);
			if (!read) return;
			this._resetOverlays();
			this.applyPending(later);
		} catch {
			// Unreachable: the rows stay as they were, and the next change or the reader's return reads again.
			return;
		}
		if (!this.dirty) {
			// Nothing is left unsaved on the rows read, so nothing keeps autosave paused.
			this.autosaveHalted = null;
			this.saveError = null;
			this.failedSave = null;
		}
		if (this._version !== null && held !== null && this._version > held)
			this.notice = {
				tone: 'success',
				text: 'This item was changed elsewhere: its work was read again.',
			};
	}

	/** The read of the rows in flight (`_reread`, `_refresh`), which another waits for rather than doubling it. */
	private _reading: Promise<void> | null = null;

	private _readOnce(read: () => Promise<void>): Promise<void> {
		if (this._reading !== null) return this._reading;
		const run = read().finally(() => {
			if (this._reading === run) this._reading = null;
		});
		this._reading = run;
		return run;
	}

	/** Set when the item's work may be past the revision this canvas read while it held unsaved edits (another person's
	 *  save told of, or a save of its own whose answer never came): read again once nothing is unsaved (`catchUp`). */
	private _behind = $state(false);
	get behind(): boolean {
		return this._behind;
	}

	/** Read the rows again if this canvas may be behind the work and holds nothing unsaved now (the person undid back to
	 *  what the rows hold): an edit made now is then built on the work as it is. */
	async catchUp(): Promise<void> {
		if (!this._behind || this.dirty || this.saving || this.gesturing()) return;
		await this.remoteChange(null);
	}

	/** Whether a save landed and the rows could not be read again after it (`UNREAD`). */
	get unread(): boolean {
		return this._unreadLater !== null;
	}

	/** Read the rows again after a save that landed while they could not be; true when they were read. */
	async reread(): Promise<boolean> {
		if (this._unreadLater !== null && !this.saving) await this._readOnce(() => this._reread());
		return this._unreadLater === null;
	}

	/**
	 * The unsaved edits by annotation id, the shape that survives a reload. With `except` (what a save in flight carries),
	 * only those it does not land: an edit whose value differs from the one it sent, a removal it did not send, a shape
	 * removed while it was in flight that it drew, and a shape it removed whose removal was undone while it was in flight,
	 * drawn again. Without, an overlay that reads what its row holds (an edit undone back to it) is no edit, and a shape
	 * drawn since the last save and removed is none either.
	 */
	pendingEdits(except?: PendingEdits): PendingEdits {
		const t = this.table;
		const drawn = this._inserts;
		const removed = this._deletes;
		// A row read from the server, or one drawn since and still drawn: a row drawn and undone has no edit to keep.
		const idOf = (index: number): string | null => {
			const id = this._idAt(index);
			return id !== null && (index < this._readRows || drawn.has(id)) ? id : null;
		};
		const sentInserts = new Set(except?.inserts.map((r) => String(r.id)));
		const sentDeletes = new Set(except?.deletes);
		const sentFields = new Map(except?.fields.map((f) => [`${f.id}:${f.field}`, f.value]));
		const sentGeometry = new Map(except?.geometry.map((g) => [g.id, g.geo]));
		const sentSpans = new Map(except?.spans.map((s) => [s.id, s]));
		const sentTimes = new Map(except?.times.map((s) => [s.id, s]));
		/** Whether an overlay of `value` is still to be saved: unlike what the save in flight sent for it, else unlike
		 *  what its row holds. */
		const unsaved = <V>(
			sent: V | undefined,
			value: V,
			own: () => V,
			same: (a: V, b: V) => boolean,
		) => (sent !== undefined ? !same(sent, value) : !same(own(), value));
		const fields: PendingEdits['fields'] = [];
		for (const [key, value] of this._overrides) {
			const sep = key.indexOf(':');
			const index = Number(key.slice(0, sep));
			const id = idOf(index);
			const field = key.slice(sep + 1);
			if (
				id !== null &&
				t !== null &&
				unsaved(
					sentFields.get(`${id}:${field}`),
					value,
					() => rawField(t, field, index) ?? '',
					(a, b) => sameFieldValue(field, a, b),
				)
			)
				fields.push({ id, field, value });
		}
		const geometry: PendingEdits['geometry'] = [];
		for (const [index, geo] of this._geoEdits) {
			const id = idOf(index);
			const at = { x: geo.x, y: geo.y, w: geo.w, h: geo.h, polygon: geo.polygon ?? null };
			if (
				id !== null &&
				unsaved(sentGeometry.get(id), at, () => this._tableGeometry(index), sameGeometry)
			)
				geometry.push({ id, geo: at });
		}
		const spans: PendingEdits['spans'] = [];
		for (const [index, span] of this._spanEdits) {
			const id = idOf(index);
			if (id !== null && unsaved(sentSpans.get(id), span, () => this._tableSpan(index), sameSpan))
				spans.push({ id, ...span });
		}
		const times: PendingEdits['times'] = [];
		for (const [index, time] of this._temporalEdits) {
			const id = idOf(index);
			if (
				id !== null &&
				unsaved<TimeEdit | null>(sentTimes.get(id), time, () => this._tableTime(index), sameTime)
			)
				times.push({ id, ...time });
		}
		const inserts = [...this._inserts.values()]
			.filter((r) => !sentInserts.has(r.id) && !removed.has(r.id))
			.map((r) => ({ ...r }));
		// A removal the save in flight sent, undone since: the save takes the shape off, and its relations with it, and it
		// is drawn again after, its relations with it.
		const links = this._linkEdits();
		for (const id of sentDeletes) {
			const index = this._indexOf(id);
			if (removed.has(id) || index === undefined) continue;
			inserts.push({ ...this._rowNow(index) });
			links.added.push(...this.linksFor(id));
		}
		return {
			inserts,
			deletes: [...this._deletes].filter(
				(id) => !sentDeletes.has(id) && (!drawn.has(id) || sentInserts.has(id)),
			),
			fields,
			geometry,
			spans,
			times,
			links,
		};
	}

	/** The unsaved edits `payload` carries, by annotation id: what its save lands. An edit of a row drawn and removed
	 *  since the last save is not in it and is still unsaved after it, so an undo of that removal while the save is in
	 *  flight finds it there; an edit of a saved row it removes goes with the row. */
	private _carried(payload: SavePayload): PendingEdits {
		const now = this.pendingEdits();
		const inserted = new Set(payload.inserts.map((row) => row.id));
		const deleted = new Set(payload.deletes);
		const fields = new Map(payload.edits.map((edit) => [edit.id, edit]));
		const ids = (list: readonly { id: string }[]) => new Set(list.map((edit) => edit.id));
		const moved = ids(payload.geometry);
		const spans = ids(payload.spans);
		const times = ids(payload.temporal);
		return {
			inserts: now.inserts.filter((row) => inserted.has(String(row.id))),
			deletes: now.deletes.filter((id) => deleted.has(id)),
			fields: now.fields.filter(
				(edit) => inserted.has(edit.id) || fields.get(edit.id)?.[edit.field] === edit.value,
			),
			geometry: now.geometry.filter((edit) => inserted.has(edit.id) || moved.has(edit.id)),
			spans: now.spans.filter((edit) => inserted.has(edit.id) || spans.has(edit.id)),
			times: now.times.filter((edit) => inserted.has(edit.id) || times.has(edit.id)),
			links: payload.links === undefined ? { added: [], removed: [] } : now.links,
		};
	}

	/** How many shapes `edits` edit that the rows as they stand do not hold, nor `edits` draw. */
	private _gone(edits: PendingEdits): number {
		const drawn = new Set(edits.inserts.map((row) => String(row['id'])));
		const ids = [...edits.fields, ...edits.geometry, ...edits.spans, ...edits.times].map(
			(e) => e.id,
		);
		return new Set(ids.filter((id) => !drawn.has(id) && this._indexOf(id) === undefined)).size;
	}

	/** Read the rows again after a save that landed while they could not be (`_unreadLater`), and put on them what the
	 *  save did not carry; the canvas takes edits again once it has. */
	private async _reread(): Promise<void> {
		const later = this._unreadLater;
		if (later === null) return;
		let read: boolean;
		try {
			read = await this._reload(undefined, { keepSelection: true });
		} catch {
			return;
		}
		if (!read) return;
		const was = this.readOnly;
		this._unreadLater = null;
		this._resetOverlays();
		this.applyPending(later);
		this._editability(was);
		this.autosaveHalted = null;
		this.notice = { tone: 'success', text: 'This item was read again.' };
	}

	/** The rows as they stand, by annotation id (`rebased`). */
	private _standing(): Standing {
		const t = this.table;
		const indexOf = new Map<string, number>();
		for (let i = 0; t && i < t.numRows; i += 1) {
			const id = rawField(t, 'id', i);
			if (id !== null) indexOf.set(id, i);
		}
		const cell = (id: string, field: string): unknown => {
			const index = indexOf.get(id);
			return t && index !== undefined ? t.getChild(field)?.get(index) : undefined;
		};
		const number = (id: string, field: string): number => {
			const value = cell(id, field);
			return typeof value === 'number' ? value : Number.NaN;
		};
		return {
			has: (id) => indexOf.has(id),
			field: (id, field) => {
				const value = cell(id, field);
				return value == null ? null : String(value);
			},
			geometry: (id) => {
				if (!indexOf.has(id)) return null;
				const outline = cell(id, 'polygon');
				return {
					x: number(id, 'x'),
					y: number(id, 'y'),
					w: number(id, 'width'),
					h: number(id, 'height'),
					polygon:
						outline != null && typeof outline === 'object' && Symbol.iterator in outline
							? Array.from(outline as Iterable<number>)
							: null,
				};
			},
			span: (id) =>
				indexOf.has(id)
					? { char_start: number(id, 'char_start'), char_end: number(id, 'char_end') }
					: null,
			time: (id) => {
				const index = indexOf.get(id);
				const at = t && index !== undefined ? timeOf(t, index, this.clockBase) : null;
				return at === null ? null : this._timeEdit(at.start, at.end);
			},
		};
	}

	/** The relations this canvas drew and removed since the rows were read, none when no link edit is unsaved. */
	private _linkEdits(): LinkChanges {
		if (this._linkRevision === this._savedLinkRevision || !this.table)
			return { added: [], removed: [] };
		const read = linksOf(this.table);
		const before = new Set(read.map(linkKey));
		const after = new Set(this.links.map(linkKey));
		return {
			added: this.links.filter((link) => !before.has(linkKey(link))),
			removed: read.filter((link) => !after.has(linkKey(link))),
		};
	}

	/** Make this canvas's relation changes on the links as read: a removal takes its link out, and a drawn relation is
	 *  added where both its shapes are among the rows (one the links already hold has landed). Returns how many drawn
	 *  relations had a shape that is gone. What it changed is unsaved. */
	private _applyLinkEdits(edits: LinkChanges): number {
		const standing = this._standing();
		const removed = new Set(edits.removed.map(linkKey));
		const links = this.links.filter((link) => !removed.has(linkKey(link)));
		let changed = links.length !== this.links.length;
		let lost = 0;
		const held = new Set(links.map(linkKey));
		for (const link of edits.added) {
			if (held.has(linkKey(link))) continue;
			if (!standing.has(link.from_shape) || !standing.has(link.to_shape)) {
				lost += 1;
				continue;
			}
			links.push(link);
			held.add(linkKey(link));
			changed = true;
		}
		if (changed) {
			this.links = links;
			this._linkRevision += 1;
			this._linksChanged();
		}
		return lost;
	}

	/** Put edits kept across a reload on the rows as read (`rebased`): those the rows already hold have landed and are
	 *  not put back. Answers whether any is left unsaved, and what of them the rows could not take, in words (empty when
	 *  they took all). */
	restorePending(kept: PendingEdits): { restored: boolean; lost: string } {
		const { edits, gone } = rebased(kept, this._standing());
		const lostLinks = this.applyPending(edits);
		return { restored: !isEmpty(edits), lost: notKept(gone, lostLinks) };
	}

	/** Apply unsaved edits by id to the rows as they are now: a row an edit names that is gone takes none, nor a relation
	 *  naming one. They go on no undo stack: they are edits already made (and on it, when this session made them), put
	 *  back on rows read again. Returns how many drawn relations named a shape that is gone. */
	applyPending(edits: PendingEdits): number {
		return this._batch(() => this._applyPending(edits));
	}

	private _applyPending(edits: PendingEdits): number {
		this._appendRows(
			edits.inserts.map((row) => makeInsertRow(row as Partial<InsertRow> & { shape_type: string })),
		);
		const t = this.table;
		if (!t) return 0;
		for (const { id, field, value } of edits.fields) {
			const index = this._indexOf(id);
			if (index !== undefined) this._setField(index, field as EditableField, value);
		}
		for (const { id, geo } of edits.geometry) {
			const index = this._indexOf(id);
			if (index === undefined) continue;
			this._geoEdits.set(index, geo);
			this.ctx?.shapes.setOverride(index, { ...geo, polygon: geo.polygon ?? [] });
		}
		for (const { id, char_start, char_end } of edits.spans) {
			const index = this._indexOf(id);
			if (index !== undefined) {
				this._spanEdits.set(index, { char_start, char_end });
				this._patchInsertRow(index, { char_start, char_end });
			}
		}
		for (const { id, ...time } of edits.times) {
			const index = this._indexOf(id);
			if (index !== undefined) {
				this._temporalEdits.set(index, time);
				this._patchInsert(index, time);
			}
		}
		for (const id of edits.deletes) this._remove(id);
		const lost = this._applyLinkEdits(edits.links);
		this._shapesChanged();
		this._tracksChanged();
		this.edits += 1;
		return lost;
	}

	/** Take the open task's rules from its captured ontology, and how the person sees its project's classes. */
	configure(ontology: TaskOntology | undefined, project = ''): void {
		this._project = project;
		const classes = standing(ontology?.classes ?? []);
		const offered = choosable(classes);
		this.allowedShapeTypes = ontologyTools(ontology);
		const [output] = this.brushOutputs;
		if (output !== undefined && !this.brushOutputs.includes(this.brushOptions.output))
			this.setBrushOptions({ output });
		this._relations = ontology?.relations ?? [];
		this.relationNames = this._relations.map((r) => r.name);
		this.textSpanClasses = offered.filter((c) => c.tools.includes('text')).map((c) => c.name);
		this.tagClasses = offered.filter((c) => c.tools.includes('tag')).map((c) => c.name);
		this.classAttributes = Object.fromEntries(
			classes
				.filter((c) => c.attributes.length > 0)
				.map((c) => [
					c.name,
					c.attributes.map((a) => ({
						name: a.name,
						type: a.type === 'int' || a.type === 'enum' || a.type === 'bool' ? a.type : 'free',
						choices: a.choices,
						required: a.required,
					})),
				]),
		);
		this.classTranscribe = Object.fromEntries(classes.map((c) => [c.name, c.transcribe]));
		this.classDefs = classes.map((c) => ({
			name: c.name,
			colour: c.colour ?? null,
			tools: c.tools,
			required: c.required,
			meaning: c.meaning,
			meaningOf: c.meaningOf,
			example: c.example ?? null,
			parent: c.parent ?? null,
			group: c.group,
		}));
		this.allowEmpty = ontology?.allow_empty ?? false;
		// The shapes are coloured by their class: the layers group by `label` as the canvas opens.
		this.setGroupBy('label');
	}

	/** Drop every pending local edit (after a flush or a conflict reload), the field edits and the rows projected under
	 *  them too: what is still unsaved is put back by `applyPending`. */
	private _resetOverlays(): void {
		this._overrides.clear();
		this._projected.invalidate();
		this._inserts.clear();
		this._deletes.clear();
		this._geoEdits.clear();
		this._spanEdits.clear();
		this._temporalEdits.clear();
	}

	/** Re-fetch the persisted annotations into the canvas + controller, clearing the
	 *  now-flushed overlay; answers whether the rows were replaced. merge_insert reorders rows, so the selection is
	 *  dropped, or with `keepSelection` moved to where the selected shape now is. With `onlyNewer`, rows read at a
	 *  version this canvas already holds replace nothing. */
	private async _reload(
		beforeSwap?: () => void,
		{
			keepSelection = false,
			onlyNewer = false,
		}: { keepSelection?: boolean; onlyNewer?: boolean } = {},
	): Promise<boolean> {
		const url = this._saveUrl;
		if (!url) return false;
		// A refused reload returns silently: the write already committed, so save() still clears the
		// flushed overlays. An unreachable one throws to save()'s catch, which keeps the pending edits
		// and the version for a retry.
		const loaded = await this._readNow(url);
		// The work was let go of while it was read (`letGoOfWork`).
		if (this._saveUrl === null) return false;
		if (!loaded.ok) {
			if (loaded.status === 0) throw new Error(loaded.detail);
			return false;
		}
		const { table, version } = loaded.data;
		this._behind = false;
		if (onlyNewer && this._version !== null && version <= this._version) return false;
		beforeSwap?.();
		const selectedId = keepSelection ? (this.selected?.id ?? null) : null;
		this._version = version;
		this._holdLayer(loaded.data);
		this._overrides.clear();
		// Rows projected under the edits just dropped are projected again, even from a table that only grew.
		this._projected.invalidate();
		const ctx = this.ctx;
		if (ctx) {
			ctx.shapes.clearOverrides(); // drop stale geometry overrides — table is authoritative
			// The delete overlay is positional, so a reload renumbering rows would leave it hiding an
			// unrelated shape. The reloaded table has the deletions applied already.
			ctx.shapes.clearDeleted();
			ctx.shapes.load(table);
			ctx.shapes.sync();
		}
		this.table = table;
		this._readRows = table.numRows;
		this.count = table.numRows;
		// AFTER `this.table` is swapped: the id→index map is built from `rows`, which reads the new
		// table. Re-pushing here is what stops a reload — which renumbers every row — from leaving
		// each edge pointing at whatever now happens to sit at its old index.
		// The links read are taken whole: what this canvas changed of them is made on them again by whoever reloaded, from
		// the unsaved edits it kept (`applyPending`), as every other unsaved edit is.
		this.links = linksOf(table);
		this._savedLinkRevision = this._linkRevision;
		this._pushLinksToCanvas();
		this._syncTracks();
		let still: number | null = null;
		for (let i = 0; selectedId !== null && i < table.numRows; i += 1)
			if (rawField(table, 'id', i) === selectedId) still = i;
		this._selectRow(still);
		return true;
	}

	// ── time: a recording's regions and a video's tracks ─────────────────────────────────────────────────────────────

	/** Called by a temporal viewer (a recording has no picture to draw on) once its annotations are read: the rows, and
	 *  the door a save writes to with the version they were read at. */
	attachTable(layer: Layer, saveUrl: string): void {
		const { table } = layer;
		this.table = table;
		this._readRows = table.numRows;
		this.count = table.numRows;
		this._saveUrl = saveUrl;
		this._version = layer.version;
		this._holdLayer(layer);
		this._adoptLinks(table);
	}

	/** Let go of the rows, unless an engine draws them. */
	detachTable(): void {
		if (this.ctx !== null) return;
		this.table = null;
		this._holdLayer(null);
	}

	/** What one unit of the item's time lasts, as its dataset declares it and the annotator names it with the rows
	 *  (`@workbench/timeline/time-base` `declaredBase`): a frame on a video, a sample on a recording. One source for what
	 *  the canvas draws and what a save keeps, so the two cannot disagree. Null where the dataset declares none: no time
	 *  is edited then. */
	readonly timeBase = $derived<TimeBase | null>(declaredBase(this.table?.schema.metadata));
	/** The base the playhead and every row's time are counted in here: the item's, else the microsecond a row migrated
	 *  from seconds is kept in, so a row is still drawn where it is on an item whose dataset declares none. */
	readonly clockBase = $derived<TimeBase>(this.timeBase ?? MICROSECONDS);

	/** Why no time can be edited on this item though it has a time line, said plainly; null where it can be. */
	readonly timeUndeclared = $derived(
		this.table !== null && this.timeBase === null
			? "This item's dataset declares no frame or sample rate, so a label cannot be placed in its time: whoever writes the dataset must declare its time base."
			: null,
	);

	/** Whether this canvas takes an edit of time now: it takes edits, of rows read with their time base. */
	readonly canEditTime = $derived(this.editing && this.timeBase !== null);

	/** Whether a region of time can be marked here now: an edit of time is taken, and the task's ontology names no class,
	 *  or one a region may take. */
	readonly canMarkTime = $derived(
		this.canEditTime &&
			(this.classDefs.length === 0 || classesFor(this.classDefs, 'segment').length > 0),
	);

	/** What can be done with regions of time on this item now, which is what its keys for them are offered by. */
	readonly regionKeys = $derived.by((): RegionKeys => {
		if (!this.canMarkTime && !this.rows.some((r) => r.shape === 'segment')) return 'none';
		return this.canEditTime ? 'edit' : 'read';
	});

	/** A row's own time from the table, before any pending edit, in units of the playhead's base; null on a row with none. */
	private _tableTime(index: number): TimeEdit | null {
		const at = this.table ? timeOf(this.table, index, this.clockBase) : null;
		return at === null ? null : this._timeEdit(at.start, at.end);
	}

	/** A time as the save sends it: units `start` to `end` of the item. */
	private _timeEdit(start: number, end: number): TimeEdit {
		return { time_start: start, time_end: end };
	}

	/** A time edit as a row draws it. */
	private _inMediaTime(time: TimeEdit): { tStart: number; tEnd: number } {
		return { tStart: time.time_start, tEnd: time.time_end };
	}

	/** A new row's time, from unit `start` to `end` of the item; none on an item whose dataset declares no time base. */
	private _moment(start: number, end: number): Partial<InsertRow> {
		return this.timeBase === null ? {} : this._timeEdit(start, end);
	}

	/** Keep a pending insert's own times in step with its time overlay: an insert's row is what its save sends. */
	private _patchInsert(index: number, time: TimeEdit | null): void {
		if (time === null) return;
		const id = this.table ? rawField(this.table, 'id', index) : null;
		const drawn = id === null ? undefined : this._inserts.get(id);
		if (id !== null && drawn !== undefined) this._inserts.set(id, { ...drawn, ...time });
	}

	/** Add a region of the recording from unit `start` to unit `end` of its time base, and open the class picker on it.
	 *  Its index, or -1. */
	addSegment(start: number, end: number, init: Partial<InsertRow> = {}): number {
		if (!this.canEditTime || !(end > start)) return -1;
		const index = this._appendInsert(
			makeInsertRow({ shape_type: 'segment', ...this._moment(start, end), ...init }),
		);
		if (index >= 0 && init.label === undefined) this.openPicker(index, 'drawn');
		return index;
	}

	/** Move or resize a row's time to unit `start`..`end` of the media's time base: an edit on the undo stack like any
	 *  other, saved on the `temporal` channel. */
	updateSegmentTime(index: number, start: number, end: number): void {
		if (!this.canEditTime || !(end >= start)) return;
		if (this._refusesEdit(index)) return;
		const id = this._idAt(index);
		if (id === null) return;
		const before = this._temporalEdits.get(index) ?? this._tableTime(index);
		const after = this._timeEdit(start, end);
		if (before !== null && before.time_start === start && before.time_end === end) return;
		this._pushUndo({ kind: 'temporal', id, before, after });
		this._temporalEdits.set(index, after);
		this._patchInsert(index, after);
		this._syncTracks();
	}

	/** Where the playhead is, as a unit of the media's time base: a shape drawn on a video is pinned to its frame, and its
	 *  tracks are drawn at it. */
	timeCursor = $state(0);
	/** On a video the rows sharing a `group` are one object's keyframes (`#lib/labels/tracks.ts`): the canvas draws each
	 *  track's box at the playhead, interpolated between its keyframes. Off for a still, where every row sits at 0. */
	trackMode = $state(false);

	setTrackMode(on: boolean): void {
		this.trackMode = on;
		this._syncTracks();
	}

	setTimeCursor(unit: number): void {
		if (unit === this.timeCursor) return;
		this.timeCursor = unit;
		this._followPlayhead();
	}

	/** The rows as tracks: every group with a time, its keyframes in time order. */
	readonly tracks = $derived.by<Track[]>(() => {
		if (!this.trackMode) return [];
		const t = this.table;
		const cell = (field: string, index: number): number | null => {
			const v = t?.getChild(field)?.get(index);
			return typeof v === 'number' ? v : null;
		};
		return tracksFrom(
			trackRows(this.rows, (index) => {
				const geo = this._geoEdits.get(index);
				return geo
					? { x: geo.x, y: geo.y, width: geo.w, height: geo.h }
					: {
							x: cell('x', index),
							y: cell('y', index),
							width: cell('width', index),
							height: cell('height', index),
						};
			}),
		);
	});

	/** Each track's number, in the order the tracks appear (`tracksFrom`): with its class, the name it goes by in the
	 *  list, the inspector, the time line and every notice ("person #3"), so two objects of one class are told apart. */
	readonly trackNumbers = $derived(new Map(this.tracks.map((t, i) => [t.group, i + 1])));

	/** A track's name: its class and its number. */
	trackName(group: string): string {
		const track = this.tracks.find((t) => t.group === group);
		return `${track?.label || 'Track'} #${this.trackNumbers.get(group) ?? '?'}`;
	}

	/** The track the selection is a keyframe of, or null. */
	readonly selectedTrack = $derived.by<Track | null>(() => {
		const index = this.selectedIndex;
		if (index === null) return null;
		return this.tracks.find((t) => t.keyframes.some((k) => k.index === index)) ?? null;
	});

	/** The tracks the person hid from the picture (they stay listed, and saved as they are), and those they locked
	 *  against edits; both by group, for this visit. */
	readonly hiddenTracks = new SvelteSet<string>();
	readonly lockedTracks = new SvelteSet<string>();

	toggleTrackHidden(group: string): void {
		if (this.hiddenTracks.has(group)) this.hiddenTracks.delete(group);
		else this.hiddenTracks.add(group);
		this._syncTracks();
	}

	toggleTrackLocked(group: string): void {
		if (this.lockedTracks.has(group)) this.lockedTracks.delete(group);
		else this.lockedTracks.add(group);
		this.ctx?.interaction.refreshEditor();
	}

	/** Whether an edit of row `index` is refused: the canvas takes none, or the row is a keyframe of a locked track, said
	 *  in a notice. The doors every edit of an existing row goes through (`deleteRow`, `updateField`, a retime) ask it, so
	 *  a lock holds whichever control or key the edit came from. */
	private _refusesEdit(index: number): boolean {
		if (!this.editing) return true;
		const group = this._lockedGroup(index);
		if (group === null) return false;
		this.notice = {
			tone: 'error',
			text: `${this.trackName(group)} is locked: unlock it to change it.`,
		};
		return true;
	}

	/** Whether the row is a keyframe of a locked track. */
	private _lockedRow(index: number): boolean {
		return this._lockedGroup(index) !== null;
	}

	/** The locked track row `index` is a keyframe of, or null: read from the row's own cell, its pending edit winning, not
	 *  through `rows`, so an action over thousands of rows asks it of each without building the list again. */
	private _lockedGroup(index: number): string | null {
		const t = this.table;
		if (this.lockedTracks.size === 0 || t === null) return null;
		const group = effectiveField(t, this._overrides, 'group', index);
		return group !== null && group !== '' && this.lockedTracks.has(group) ? group : null;
	}

	/** The track a keyframe action is for: the one named, else the selection's. Null, with the reason said, when there is
	 *  none, the canvas takes no edit, or the track is locked. */
	private _actionTrack(group: string | undefined): Track | null {
		if (!this.trackMode || !this.editing) return null;
		const track = group ? this.tracks.find((t) => t.group === group) : (this.selectedTrack ?? null);
		if (!track) {
			this.notice = {
				tone: 'error',
				text: 'Select a track first: pick its box or its entry in the list.',
			};
			return null;
		}
		if (this.lockedTracks.has(track.group)) {
			this.notice = {
				tone: 'error',
				text: `${this.trackName(track.group)} is locked: unlock it to change it.`,
			};
			return null;
		}
		return track;
	}

	/** Where unit `t` of the playhead's base is, as the transport's clock reads it, to the hundredth. */
	clockAt(t: number): string {
		return formatFrameClock(secondsOf(t, this.clockBase), 0).clock;
	}

	/** A keyframe of the track at the playhead, as the box is drawn there: the moment its motion is pinned. */
	keyframeHere(group?: string): void {
		const track = this._actionTrack(group);
		if (!track) return;
		const name = this.trackName(track.group);
		const at = this.timeCursor;
		if (this._keyframeNear(track.group, at) !== null) {
			this.notice = {
				tone: 'success',
				text: `${name} already has a keyframe at ${this.clockAt(at)}.`,
			};
			return;
		}
		const box = boxAt(track, at);
		if (!box) {
			this.notice = {
				tone: 'error',
				text: `${name} is outside the picture at ${this.clockAt(at)}: bring it back in first.`,
			};
			return;
		}
		const row = track.keyframes[0];
		this._appendInsert(
			makeInsertRow({
				shape_type: 'bbox',
				x: box.x,
				y: box.y,
				width: box.width,
				height: box.height,
				...this._moment(at, at),
				label: row?.label ?? track.label,
				group: track.group,
			}),
		);
		this._syncTracks();
		this.notice = {
			tone: 'success',
			text: `${name}: keyframe at ${this.clockAt(at)}.`,
			of: 'edit',
		};
	}

	/** The time canvas's seek to a unit of the media's time base, which the inspector's keyframes and the transport's
	 *  keyframe steps go through; set by the canvas that holds the media element. */
	seekTime = $state.raw<((unit: number) => void) | null>(null);

	/** Go to the selected track's keyframe before (-1) or after (+1) the playhead. False when there is none that way. */
	stepKeyframe(direction: -1 | 1): boolean {
		const track = this.selectedTrack;
		if (!track || !this.seekTime) return false;
		const kf = keyframeBeside(track, this.timeCursor, direction);
		if (!kf) return false;
		this.seekTime(kf.t);
		return true;
	}

	/** The keyframe of the row's track on frame `at`, or null. */
	private _keyframeNear(group: string, at: number): { index: number } | null {
		const track = this.tracks.find((tr) => tr.group === group);
		const kf = track?.keyframes.find((k) => k.t === at);
		return kf ? { index: kf.index } : null;
	}

	/** The time canvas's keys, while an item with time is open: the page hands them every key the focus did not take, so
	 *  the frame a box was just drawn on steps and plays as the strip does. True when the key was one of them. */
	timeKeys = $state.raw<((e: KeyboardEvent) => boolean) | null>(null);

	/** A box of a track moved at the playhead. On its keyframe's own moment it is that keyframe's edit (false: the
	 *  caller queues it as a geometry edit); elsewhere it becomes a new keyframe at the playhead (true). */
	private _keyframeAt(index: number, geo: GeometryUpdate): boolean {
		const row = this.rows.find((r) => r.index === index);
		if (!row || !row.group) return false;
		const at = this.timeCursor;
		const near = this._keyframeNear(row.group, at);
		if (near !== null && near.index === index) return false;
		if (near !== null) {
			this._moveShape(near.index, geo);
			this._syncTracks();
			return true;
		}
		this._appendInsert(
			makeInsertRow({
				shape_type: row.shape || 'bbox',
				x: geo.x,
				y: geo.y,
				width: geo.w,
				height: geo.h,
				polygon: geo.polygon ?? [],
				...this._moment(at, at),
				label: row.label,
				group: row.group,
			}),
		);
		this._syncTracks();
		return true;
	}

	/** A row's geometry: its pending edit, else the table's. */
	private _geometryOf(index: number): { x: number; y: number; w: number; h: number } {
		const geo = this._geoEdits.get(index);
		if (geo) return { x: geo.x, y: geo.y, w: geo.w, h: geo.h };
		const t = this.table;
		const at = (field: string): number => {
			const v = t?.getChild(field)?.get(index);
			return typeof v === 'number' ? v : 0;
		};
		return { x: at('x'), y: at('y'), w: at('width'), h: at('height') };
	}

	/** Hand the tracks to the canvas, which draws each one's box at the playhead on the GPU (`AnnotationLayer.setTracks`),
	 *  with the tracks hidden, and every shape pinned to one frame (a polygon, a point) with that frame, drawn on it
	 *  alone; then the playhead. Called when the rows, the tracks or what is hidden changed, never per frame. */
	private _syncTracks(): void {
		const labels = this.ctx?.shapes;
		if (!labels) return;
		const pinned = this.trackMode ? pinnedRows(this.rows, this.tracks) : new Map<number, number>();
		labels.setTracks(this.tracks, this.hiddenTracks, pinned);
		this._followPlayhead();
	}

	/** The playhead moved, or the tracks did: the canvas draws them at it (one word of time a frame), and a selected
	 *  track's selection follows to the keyframe that stands for it there, its handles where its box is now. */
	private _followPlayhead(): void {
		const labels = this.ctx?.shapes;
		if (!labels) return;
		labels.setTime(this.timeCursor);
		const im = this.ctx?.interaction;
		const selected = this.selectedIndex;
		if (selected === null) return;
		const track = this.selectedTrack;
		const shown = track ? keyframeShown(track, this.timeCursor) : undefined;
		if (shown && shown.index !== selected && !this.multiSelect) this._selectRow(shown.index);
		else im?.refreshEditor();
	}

	/** Copy the selected track's box at the playhead to the frame `step` frames on, as a keyframe there. */
	copyToNextFrame(step = 1): void {
		const track = this._actionTrack(undefined);
		const row = track ? this.rows.find((r) => r.index === track.keyframes[0]?.index) : undefined;
		const box = track ? boxAt(track, this.timeCursor) : null;
		if (!row || !track || !box) return;
		const at = this.timeCursor + step;
		const near = this._keyframeNear(track.group, at);
		const geo = { x: box.x, y: box.y, w: box.width, h: box.height, polygon: null };
		if (near !== null) {
			this._moveShape(near.index, geo);
		} else {
			this._appendInsert(
				makeInsertRow({
					shape_type: row.shape || 'bbox',
					x: box.x,
					y: box.y,
					width: box.width,
					height: box.height,
					...this._moment(at, at),
					label: row.label,
					group: track.group,
				}),
			);
		}
		this._syncTracks();
	}

	/** A row's box on the screen, in CSS pixels of the canvas, at the view as it is now (a track's box at the playhead);
	 *  null without a canvas or a box. Reads `viewport`, so a caller deriving from it follows zoom and pan. */
	screenBoxOf(index: number): { x: number; y: number; width: number; height: number } | null {
		void this.viewport;
		const ctx = this.ctx;
		if (!ctx) return null;
		// A region of the time line and a text span have no box on the picture: their pickers open where they are drawn.
		const shape = this.rows.find((r) => r.index === index)?.shape;
		if (shape === 'segment' || shape === 'text') return null;
		const track = this.tracks.find((tr) => tr.keyframes.some((k) => k.index === index));
		const box = track ? boxAt(track, this.timeCursor) : null;
		const g = box ? { x: box.x, y: box.y, w: box.width, h: box.height } : this._geometryOf(index);
		const a = ctx.interaction.worldToScreen(g.x, g.y);
		const b = ctx.interaction.worldToScreen(g.x + g.w, g.y + g.h);
		return {
			x: Math.min(a.x, b.x),
			y: Math.min(a.y, b.y),
			width: Math.abs(b.x - a.x),
			height: Math.abs(b.y - a.y),
		};
	}

	/** Mark the selected track as leaving the picture at the playhead (an outside keyframe: a box of no area, the
	 *  track absent from here to its next keyframe), or, on one already outside, bring it back as the box before it. */
	toggleOutside(group?: string): void {
		const track = this._actionTrack(group);
		const row = track ? this.rows.find((r) => r.index === track.keyframes[0]?.index) : undefined;
		if (!row || !track) return;
		const at = this.timeCursor;
		const near = this._keyframeNear(track.group, at);
		const before = [...track.keyframes].reverse().find((k) => k.t < at && !k.outside);
		if (near !== null) {
			const kf = track.keyframes.find((k) => k.index === near.index);
			const back = kf?.outside && before ? before : null;
			const geo = back
				? { x: back.x, y: back.y, w: back.width, h: back.height, polygon: null }
				: { x: kf?.x ?? 0, y: kf?.y ?? 0, w: 0, h: 0, polygon: null };
			this._moveShape(near.index, geo);
		} else {
			const box = boxAt(track, at);
			this._appendInsert(
				makeInsertRow({
					shape_type: row.shape || 'bbox',
					x: box?.x ?? 0,
					y: box?.y ?? 0,
					width: 0,
					height: 0,
					...this._moment(at, at),
					label: row.label,
					group: track.group,
				}),
			);
		}
		this._syncTracks();
		const now = this.tracks.find((t) => t.group === track.group);
		const present = now ? boxAt(now, at) !== null : false;
		this.notice = {
			tone: 'success',
			text: present
				? `${this.trackName(track.group)} is back in the picture at ${this.clockAt(at)}.`
				: `${this.trackName(track.group)} leaves the picture at ${this.clockAt(at)}: it is not drawn until a keyframe brings it back.`,
			of: 'edit',
		};
	}

	/** Move a keyframe to another moment (its lane's drag), on the undo stack. */
	retimeKeyframe(index: number, at: number): void {
		this.updateSegmentTime(index, at, at);
	}

	// ── assist: a model's proposals on the item ─────────────────────────────────────────────────────────────────────────

	/** The unit the canvas labels, which the assist doors name: set by the shell. */
	unit: AssistUnit | null = null;
	/** The model armed on the canvas: its next click (a model that takes points) or box (one that takes a box) is its
	 *  prompt rather than a drawn shape. Null when none. */
	assistModel = $state.raw<AssistModel | null>(null);
	/** What a model that takes words is asked to find. */
	assistPrompt = $state('');
	/** A click session: every click so far, each request carrying them all (the endpoint keeps no session), so one more
	 *  click refines the same object. */
	assistPoints = $state<AssistPoint[]>([]);
	/** Whether the next click says "this" (true) or "not this" (false). */
	assistPointPositive = $state(true);
	/** Proposals scored below this never reach the item (0 keeps every one); how many it held back is said. */
	assistMinConfidence = $state(0);
	/** The model being asked, while its answer is on its way; null when nothing is. */
	assistAsking = $state<string | null>(null);
	readonly assistBusy = $derived(this.assistAsking !== null);
	/** Why the last ask got no proposals: the annotator's own words for an endpoint that was slow, failed or refused it,
	 *  shown until the next ask. Never an empty answer. */
	assistError = $state<string | null>(null);
	/** The rows the session's last answer added, which the next answer replaces. */
	private _assistSessionRows: { id: string; index: number }[] = [];

	/** Arm a model (its clicks and boxes become its prompts) or, with null, put it away. Changing it ends a session,
	 *  keeping its last answer. */
	setAssistModel(model: AssistModel | null): void {
		if (model?.name !== this.assistModel?.name) this.finishAssistSession();
		this.assistModel = model;
		if (model !== null) this.setTool('rect');
	}

	/** One more click of the session, and the model asked again with every click so far. */
	addAssistPoint(x: number, y: number): void {
		if (this.assistModel === null) return;
		this.assistPoints = [...this.assistPoints, { x, y, positive: this.assistPointPositive }];
		void this.assist({ points: this.assistPoints });
	}

	/** End the session, keeping its last answer: the next click starts a new object. */
	finishAssistSession(): void {
		this.assistPoints = [];
		this.assistPointPositive = true;
		this._assistSessionRows = [];
	}

	/**
	 * Ask the armed model (or `model`) for proposals on the unit. They arrive as `prediction` rows from
	 * `model:<name>`, each naming the model's version and its score, on the item's undo stack and saved like any shape,
	 * for the person to keep (A) or reject (R), or all at once (Alt+A, Alt+R). On a video they are pinned to the
	 * playhead, a box as a new track's first keyframe. A refinement of a session replaces the session's previous answer,
	 * once the new one is in hand. An ask the annotator refuses (no endpoint, a slow or failing one, a refused ask) is
	 * said in its words, as an error.
	 */
	async assist(
		opts: {
			model?: AssistModel;
			region?: { x: number; y: number; width: number; height: number };
			points?: AssistPoint[];
		} = {},
	): Promise<void> {
		const model = opts.model ?? this.assistModel;
		const unit = this.unit;
		if (model === null || unit === null || !this.editing || this.assistBusy) return;
		this.assistAsking = model.title || model.name;
		this.assistError = null;
		try {
			const answer = await requestAssist(unit, {
				model: model.name,
				prompt: takes(model, 'text') ? this.assistPrompt.trim() : '',
				region: opts.region ?? null,
				points: opts.points ?? [],
			});
			if (!answer.ok) {
				this.assistError = answer.detail;
				this.notice = { tone: 'error', text: `Assist failed: ${answer.detail}` };
				return;
			}
			if (this.held !== null) {
				// Asked while the canvas took edits, answered when it no longer does: a proposal added now could be neither
				// kept nor removed.
				this.notice = { tone: 'error', text: `The answer was not added: ${this.held}` };
				return;
			}
			const { proposals, dropped } = answer.data;
			const kept = proposals.filter(
				(p) => this.assistMinConfidence <= 0 || p.score >= this.assistMinConfidence,
			);
			const refining = (opts.points?.length ?? 0) > 0;
			const added = this._group(() => {
				if (refining) this._retractSessionRows();
				const rows = kept.map((p) => {
					const fields = proposalFields(answer.data, p);
					const temporal = !this.trackMode
						? {}
						: {
								...this._moment(this.timeCursor, this.timeCursor),
								...(fields.shape_type === 'bbox' ? { group: newTrackId() } : {}),
							};
					return makeInsertRow({ ...temporal, ...fields });
				});
				const indices = this._appendInserts(rows);
				return rows.map((row, k) => ({ id: row.id, index: indices[k] ?? -1 }));
			});
			if (refining) this._assistSessionRows = added;
			const below = proposals.length - kept.length;
			const said = [
				`${counted(kept.length, 'proposal')} from ${answer.data.model} ${answer.data.version}${kept.length > 0 ? ': A keeps, R rejects, Alt+A keeps all, Alt+R removes all' : ''}`,
				below > 0 ? `${below} below the ${this.assistMinConfidence.toFixed(2)} threshold` : '',
				dropped.length > 0 ? `${dropped.length} outside this task's classes (${dropped[0]})` : '',
			].filter(Boolean);
			this.notice = {
				tone: kept.length > 0 ? 'success' : 'error',
				text: said.join(' · '),
				of: 'edit',
			};
		} finally {
			this.assistAsking = null;
		}
	}

	// ── proposals: a model's shapes nobody kept or removed yet ───────────────────────────────────────────────────────

	/** The item's proposals nobody kept or removed: what keeps it from being submitted (`submitBlockers`), as the
	 *  annotator counts them (every `prediction` row). */
	readonly proposals = $derived(this.rows.filter((r) => r.status === 'prediction'));

	/** Keep every proposal of the item (each becomes the person's, still naming the model that made it): one action, one
	 *  undo. */
	keepAllProposals(): void {
		const rows = this.proposals;
		if (!this.editing || rows.length === 0) return;
		const locked = this._lockedNames(rows.map((r) => r.index));
		let untouched = 0;
		this._group(() => {
			for (const r of rows) if (!this.updateField(r.index, 'status', 'accepted')) untouched += 1;
		});
		this._bulkNotice(
			`Kept ${counted(rows.length, 'proposal')}`,
			(k) => `Kept ${k} of ${counted(rows.length, 'proposal')}`,
			untouched,
			rows.length,
			locked,
		);
	}

	/** Remove every proposal of the item: one action, one undo. */
	removeAllProposals(): void {
		const rows = this.proposals;
		if (!this.editing || rows.length === 0) return;
		const locked = this._lockedNames(rows.map((r) => r.index));
		let untouched = 0;
		this._group(() => {
			for (const r of rows) if (!this.deleteRow(r.index)) untouched += 1;
		});
		this._bulkNotice(
			`Removed ${counted(rows.length, 'proposal')}`,
			(k) => `Removed ${k} of ${counted(rows.length, 'proposal')}`,
			untouched,
			rows.length,
			locked,
		);
	}

	/** Take back the rows the session's last answer added, in the action that refines them, so one undo gives them
	 *  back; one still unsaved reaches the wire neither way. */
	private _retractSessionRows(): void {
		for (const { id } of this._assistSessionRows) {
			const index = this._indexOf(id);
			if (index === undefined || !this._present(id)) continue;
			this._pushUndo({ kind: 'presence', id, row: this._rowNow(index), links: [], present: false });
			this._remove(id);
		}
		this._assistSessionRows = [];
	}

	// ── compare: another version of the item beside the reader's own ────────────────────────────────────────────────

	/** The version shown beside the item's own rows, or null. */
	get compare(): CompareVersion | null {
		return this._compare;
	}
	set compare(version: CompareVersion | null) {
		// With nothing compared, the decoded masks are let go.
		if (version === null) this._maskBits.clear();
		this._compare = version;
	}
	private _compare = $state.raw<CompareVersion | null>(null);

	/** The compared masks' pixels by their run lengths and size (`maskKey`), decoded when the comparison first reads
	 *  one and kept for as long as something compares: null for counts that are not a mask of the size the row states,
	 *  which stays compared by its box. Not state: the same cells always decode to the same pixels. */
	private readonly _maskBits = new Map<string, MaskBits | null>();
	/** Each table's polygon outlines as arrays, one per row for as long as the table lives, so the comparison knows an
	 *  outline it has measured (`compare.ts`). */
	private readonly _outlines = new WeakMap<Table, Map<number, number[]>>();

	/** A compared row's mask as the pixels it covers, decoded once (`_maskBits`). */
	private _maskPixels(cell: MaskCell): MaskBits | null {
		const key = maskKey(cell);
		let bits = this._maskBits.get(key);
		if (bits === undefined) this._maskBits.set(key, (bits = decodeMask(cell)));
		return bits;
	}

	/** A row of a table as the comparison reads it. */
	private _compareShape(table: Table, row: AnnoRow, texts: Map<string, string>): CompareShape {
		const num = (field: string): number => {
			const v = table.getChild(field)?.get(row.index);
			return typeof v === 'number' ? v : 0;
		};
		const own = table === this.table ? this._geoEdits.get(row.index) : undefined;
		const box =
			row.shape === 'segment' || row.shape === 'tag' || row.shape === 'text'
				? null
				: own
					? { x: own.x, y: own.y, w: own.w, h: own.h }
					: { x: num('x'), y: num('y'), w: num('width'), h: num('height') };
		const parentText = texts.get(row.parentId);
		const cell = (field: string): unknown => table.getChild(field)?.get(row.index);
		const stored = (): number[] | null => {
			let kept = this._outlines.get(table);
			if (!kept) this._outlines.set(table, (kept = new Map()));
			let outline = kept.get(row.index);
			if (outline === undefined) {
				const drawn = cell('polygon');
				if (drawn == null) return null;
				kept.set(row.index, (outline = Array.from(drawn as Iterable<number>, Number)));
			}
			return outline;
		};
		const outline = row.shape === 'polygon' ? (own?.polygon ?? stored()) : null;
		const picture = row.shape === 'mask' ? maskCellOf(table, row.index) : null;
		return {
			index: row.index,
			id: row.id,
			shape: row.shape,
			label: row.label,
			box,
			outline,
			mask: picture === null ? null : this._maskPixels(picture),
			time: row.tStart !== null && row.tEnd !== null ? { start: row.tStart, end: row.tEnd } : null,
			span:
				row.shape === 'text' &&
				parentText !== undefined &&
				row.charStart !== null &&
				row.charEnd !== null
					? { text: parentText, start: row.charStart, end: row.charEnd }
					: null,
		};
	}

	/** The rows the other version holds, as the canvas shows them. */
	readonly compareRows = $derived.by<AnnoRow[]>(() => {
		const version = this.compare;
		if (version === null) return [];
		if (version.table === null) return this.rows.filter((r) => isProposal(r));
		return projectRows(version.table, new Map(), [], this.clockBase);
	});

	/** The item's own rows paired with the other version's, each pair saying how it stands. */
	readonly compareDiff = $derived.by<DiffEntry[]>(() => {
		const version = this.compare;
		const table = this.table;
		if (version === null || table === null) return [];
		const marks = (r: AnnoRow) => !(r.shape === 'text' && r.parentId === '');
		const textsOf = (rows: readonly AnnoRow[]) => new Map(rows.map((r) => [r.id, r.text]));
		const mineRows = (
			version.table === null ? this.rows.filter((r) => !isProposal(r)) : this.rows
		).filter(marks);
		const theirTable = version.table ?? table;
		const theirRows = this.compareRows.filter(marks);
		const mine = mineRows.map((r) => this._compareShape(table, r, textsOf(this.rows)));
		const theirs = theirRows.map((r) =>
			this._compareShape(
				theirTable,
				r,
				textsOf(version.table === null ? this.rows : this.compareRows),
			),
		);
		return diffVersions(mine, theirs, this.ctx?.interaction.frameOf?.() ?? null);
	});

	/**
	 * Take the other version's shape into the item, in place of the item's own where the two are one shape differing.
	 * A proposal on the item's own rows is kept (accepted); another replica's shape is copied in as the reader's own
	 * accepted row, its source kept, a span re-anchored into the item's text holding the same words. One action on the
	 * undo stack. True when something was taken.
	 */
	takeFromCompare(entry: DiffEntry): boolean {
		const version = this.compare;
		const table = this.table;
		const theirs = entry.theirs;
		if (version === null || table === null || theirs === null || !this.editing) return false;
		let taken = theirs.index;
		return this._group(() => {
			if (version.table === null) {
				this.updateField(theirs.index, 'status', 'accepted');
			} else if ((taken = this._copyIn(version.table, theirs)) < 0) return false;
			if (entry.kind === 'changed' && entry.mine !== null) this._standIn(taken, entry.mine.index);
			this.notice = {
				tone: 'success',
				text: `Took ${theirs.label || theirs.shape} from ${version.name}`,
				of: 'edit',
			};
			return true;
		});
	}

	/** Row `taken` takes the place of row `old`, which is deleted: what names the old shape names the new one from here,
	 *  its relations and the spans marked in its text, each on the same words where the text differs. */
	private _standIn(taken: number, old: number): void {
		const [now, before] = [this._idAt(taken), this._idAt(old)];
		if (now === null || before === null || this._refusesEdit(old)) return;
		const text = (id: string): string => this.rows.find((r) => r.id === id)?.text ?? '';
		const spans = this.rows
			.filter((r) => r.parentId === before)
			.map((r) => ({ index: r.index, start: r.charStart ?? 0, end: r.charEnd ?? 0 }));
		const names = new Map([[before, now]]);
		const links = [before, ...spans.map((s) => this._idAt(s.index)!)].flatMap((id) =>
			this.linksFor(id),
		);
		for (const { index, start, end } of remapSpans(text(before), text(now), spans)) {
			const { id, ...span } = this._rowNow(index);
			if (start === null || end === null) continue;
			const moved = this._appendInsert(
				makeInsertRow({ ...span, parent_id: now, char_start: start, char_end: end }),
			);
			const movedId = this._idAt(moved);
			if (id !== undefined && movedId !== null) names.set(id, movedId);
		}
		for (const { index } of spans) this.deleteRow(index);
		this.deleteRow(old);
		for (const link of links) {
			const [from_shape, to_shape] = [link.from_shape, link.to_shape].map(
				(id) => names.get(id) ?? id,
			) as [string, string];
			// Two shapes of the item taken as one relate to nothing: a shape has no relation to itself.
			if (from_shape !== to_shape && this._present(from_shape) && this._present(to_shape))
				this.addLink({ ...link, from_shape, to_shape });
		}
	}

	/** Copy a row of another version's table into the item as an accepted row of the reader's: its index, or -1. */
	private _copyIn(from: Table, shape: CompareShape): number {
		const row = from.get(shape.index) as Record<string, unknown> | null;
		if (!row) return -1;
		const str = (field: string): string =>
			typeof row[field] === 'string' ? (row[field] as string) : '';
		const num = (field: string): number =>
			typeof row[field] === 'number' ? (row[field] as number) : 0;
		const maskSide = (field: string): number | null =>
			typeof row[field] === 'number' ? (row[field] as number) : null;
		const polygon =
			row['polygon'] == null ? [] : Array.from(row['polygon'] as ArrayLike<number>, Number);
		const time = timeOf(from, shape.index, this.clockBase);
		// A model's row taken from another replica still says which model, at which version and score, made it; one
		// that cannot say both is taken in as the reader's own, since the annotator refuses a model's row without them.
		const version = str('model_version');
		const score = typeof row['confidence'] === 'number' ? row['confidence'] : null;
		const named = str('source') || 'human';
		const madeBy = named.startsWith('model:') && version !== '' && score !== null;
		const source = named.startsWith('model:') && !madeBy ? 'human' : named;
		let parent = '';
		if (shape.span !== null) {
			const words = shape.span.text;
			const line = this.rows.find(
				(r) => r.parentId === '' && r.shape !== 'tag' && r.text === words,
			);
			if (!line) {
				this.notice = {
					tone: 'error',
					text: 'Not taken: this item holds no text with the same words for the span to range into.',
				};
				return -1;
			}
			parent = line.id;
		}
		return this._appendInsert(
			makeInsertRow({
				shape_type: shape.shape,
				x: num('x'),
				y: num('y'),
				width: num('width'),
				height: num('height'),
				rotation: num('rotation'),
				polygon,
				...(time === null ? {} : this._moment(time.start, time.end)),
				text: str('text'),
				label: shape.label,
				group: str('group'),
				mask: str('mask'),
				mask_height: maskSide('mask_height'),
				mask_width: maskSide('mask_width'),
				parent_id: parent,
				char_start: shape.span?.start ?? -1,
				char_end: shape.span?.end ?? -1,
				status: 'accepted',
				source,
				...(madeBy ? { model_version: version, confidence: score } : {}),
				metadata: str('metadata') || '{}',
			}),
		);
	}

	// ── zoom ──
	get end(): ZoomEnd | null {
		return pictureEnd(this.scale);
	}
	zoomIn(): void {
		this.ctx?.image.zoomIn();
	}
	zoomOut(): void {
		this.ctx?.image.zoomOut();
	}
	resetView(): void {
		this.ctx?.image.resetView();
	}
	actualSize(): void {
		this.ctx?.image.actualSize();
	}

	// ── layers ──
	/** Group the layers by `column`. What is set of a class is the project's and stays; what is set of a layer of any other
	 *  column goes with it. */
	setGroupBy(column: string): void {
		this.groupByColumn = column;
		this._layerLooks.clear();
		this._syncLayers();
	}
	/** Hide layer `name`, or show it again: a class with every one under it. */
	toggleLayer(name: string): void {
		if (this.groupByColumn === 'label') {
			const hide = !labelLook.hidden(this._project).has(name);
			labelLook.setHidden(this._project, branchOf(this.classDefs, name), hide);
		} else {
			const look = this._layerLooks.get(name);
			this._layerLooks.set(name, { ...look, hidden: !look?.hidden });
		}
		this._syncLayers();
	}
	/** Show the hidden ones of the classes `names`. */
	showClasses(names: readonly string[]): void {
		const hidden = labelLook.hidden(this._project);
		const shown = new Set(names.filter((name) => hidden.has(name)));
		if (shown.size === 0) return;
		labelLook.setHidden(this._project, shown, false);
		this._syncLayers();
	}
	/** Draw layer `name` in a colour (`#rrggbb`) or at an opacity (0 to 1, a share of what each part of its shapes is drawn
	 *  at); null: as it is by itself. A class's own colour, or all of the opacity, is nothing of the person's to keep. */
	setLayerLook(name: string, change: ClassLook | null): void {
		const byClass = this.groupByColumn === 'label';
		const layer = this._layerLooks.get(name);
		const held = byClass ? labelLook.classes(this._project).get(name) : layer;
		const { colour, opacity = 1 } = change === null ? {} : { ...held, ...change };
		const own = byClass ? classColours(this.classDefs).get(name) : undefined;
		const look: ClassLook = {
			...(colour === undefined || colour === own ? {} : { colour }),
			...(opacity === 1 ? {} : { opacity: Math.max(LEAST_OPACITY, opacity) }),
		};
		if (byClass)
			labelLook.setClass(this._project, name, Object.keys(look).length > 0 ? look : null);
		else this._layerLooks.set(name, { ...look, hidden: layer?.hidden ?? false });
		this._syncLayers();
	}

	// ── internals ──
	private _mirrorSelection(set: ReadonlySet<number>): void {
		this.selectedSet.clear();
		for (const i of set) this.selectedSet.add(i);
	}
	/** Draw the item's rows by what is set of their classes, and of the layers they are grouped by. */
	private _syncLayers(): void {
		const chosen = labelLook.classes(this._project);
		const hidden = labelLook.hidden(this._project);
		const classes = new Map<string, ValueLook>();
		for (const name of new Set([...this.classColour.keys(), ...chosen.keys(), ...hidden]))
			classes.set(
				name,
				valueLook({
					hidden: hidden.has(name),
					colour: this.classColour.get(name),
					opacity: chosen.get(name)?.opacity,
				}),
			);
		const layers = new Map([...this._layerLooks].map(([name, look]) => [name, valueLook(look)]));
		this.ctx?.shapes.setLayerConfig({ classes, column: this.groupByColumn, layers });
	}
}
