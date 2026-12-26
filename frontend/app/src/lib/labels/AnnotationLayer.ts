import type { FrameMeter } from '@workbench/gpu/frame';
import type { OpenSpan } from '@workbench/gpu/perf';
import { Table } from 'apache-arrow';
import { DEFAULT_ALPHA } from '#lib/gpu/draw/default-alpha.ts';
import {
	POINT_MARKER_PX,
	ShapeLayer,
	type ShapeFrame,
	type ShapeLook,
} from '#lib/gpu/draw/shape-layer.ts';
import { nextTask } from '#lib/next-task.ts';
import { whenIdle } from '#lib/gpu/labels/idle-fold.ts';
import {
	movedLinks,
	packLinks,
	type LinkEdge,
	type PackedLinks,
} from '#lib/gpu/labels/link-path.ts';
import { LabelMasks, type MaskBox } from '#lib/gpu/labels/masks.ts';
import { rowsRead } from '#lib/rows-read.ts';
import {
	FORM_BOX,
	FORM_LINE,
	FORM_NONE,
	FORM_POINT,
	FORM_POLYGON,
	cutStagedFills,
	packSegments,
	Scene,
	stageBase,
	type Packed,
	type ShapeRows,
} from '#lib/gpu/labels/scene.ts';
import {
	colourWord,
	STYLE_DIMMED,
	STYLE_HIDDEN,
	STYLE_HOVERED,
	STYLE_PROPOSAL,
	STYLE_SELECTED,
	STYLE_SUPERSEDED,
	STYLE_TRACKED,
	STYLE_WORDS,
} from '#lib/gpu/labels/style.ts';
import type { StageLayer } from '#lib/gpu/stage.ts';
import {
	appendCodes,
	appendedTo,
	appendLabelColumns,
	codeOf,
	readCodes,
	readLabelColumns,
	type Codes,
	type LabelColumns,
} from '#lib/gpu/labels/columns.ts';
import {
	PICK_TOLERANCE_PX,
	pickAt,
	ShapeIndex,
	type PickKind,
	type PickShape,
	type PickSource,
} from '#lib/gpu/labels/shape-index.ts';
import type { ViewportBounds } from '#lib/media/image/ImageView.ts';
import { boxCorners, HIT_THRESHOLD_PX } from './geometry.ts';
import { boxAt, keyframeShown, segmentsOf, type Box, type Track } from './tracks.ts';

/** The colour a shape is drawn in when neither its class nor its layer has one (purple), and what the Layers panel's
 *  square shows for it (`AnnotatorController.layers`): one colour, named once. */
export const DEFAULT_LAYER_COLOUR = 0x8b5cf6;

/** Function that maps a status string to a hex color */
export type ColorFn = (status: string) => number;

/** How shapes are drawn: the fill's opacity, the outline's width in CSS pixels at every zoom and its opacity, and a brush
 *  mask's opacity. A part at 0 is not drawn, but for what is selected or under the pointer (`shapes.pipeline.ts`). */
export interface AnnotationStyle {
	fillAlpha: number;
	strokeWidth: number;
	strokeAlpha: number;
	maskAlpha: number;
	/** How the shape under the pointer is told from the others (`ShapeLook.pointed`). */
	pointed: ShapeLook['pointed'];
	/** The shape types not drawn at all, nor found by a press. */
	without: readonly string[];
}

/** How the rows holding one value of a column are drawn, where a person or the ontology says. */
export interface ValueLook {
	hidden?: boolean;
	/** `0xRRGGBB`. */
	colour?: number;
	/** 0 to 1: a share of each part's own opacity. */
	opacity?: number;
}

/** How the rows are drawn by what they hold. */
export interface LayerConfig {
	/** By class: every row's, whatever the layers are grouped by. */
	classes: ReadonlyMap<string, ValueLook>;
	/** The column the layers are grouped by, and what is set of its layers over their rows' classes: a colour in place of
	 *  theirs, an opacity as a share of theirs. */
	column: string;
	layers: ReadonlyMap<string, ValueLook>;
}

/**
 * The table's shape names are the service's (`@workbench/labeling/shape-types`: `keypoint`, `polyline`, `bbox`), the
 * engine's are its tools' (`point`, `line`, `rect`). Read into the engine's once, where a table is loaded, so its renderer,
 * hit-testing and editors speak one vocabulary; a name either side shares passes unchanged.
 */
const ENGINE_SHAPE: Readonly<Record<string, string>> = {
	keypoint: 'point',
	polyline: 'line',
	bbox: 'rect',
};
const engineShape = (shapeType: string): string => ENGINE_SHAPE[shapeType] ?? shapeType;

/** A row's kind, from its shape type's code: what drawing and picking tell apart. */
const KIND_OTHER = 0;
const KIND_MASK = 1;
const KIND_POINT = 2;
/** A line or a baseline: an open path. */
const KIND_LINE = 3;
/** A box, whatever polygon its row carries. */
const KIND_BOX = 4;
const KIND_POLYGON = 5;

function kindOf(engineName: string): number {
	if (engineName === 'mask') return KIND_MASK;
	if (engineName === 'point') return KIND_POINT;
	if (engineName === 'line' || engineName === 'baseline') return KIND_LINE;
	if (engineName === 'rect') return KIND_BOX;
	if (engineName === 'polygon') return KIND_POLYGON;
	return KIND_OTHER;
}

/** Which kinds `shapes` (shape types) are, a byte a kind. */
function kindsOf(shapes: readonly string[]): Uint8Array {
	const kinds = new Uint8Array(KIND_POLYGON + 1);
	for (const shape of shapes) kinds[kindOf(engineShape(shape))] = 1;
	return kinds;
}

/** What a press finds of a row drawn as each form. */
const PICKED: Readonly<Record<number, PickKind>> = {
	[FORM_BOX]: 'box',
	[FORM_POINT]: 'point',
	[FORM_LINE]: 'line',
	[FORM_POLYGON]: 'polygon',
};

/** The columns a layer can be grouped by that are read with the rest, each with no text for a null row as the group
 *  wants (status is not among them: its null row reads as a proposal). */
const READ_CODES: Readonly<Record<string, 'label' | 'group' | 'source'>> = {
	label: 'label',
	group: 'group',
	source: 'source',
};

const DEFAULT_STYLE: AnnotationStyle = {
	fillAlpha: DEFAULT_ALPHA.fill,
	strokeWidth: 2,
	strokeAlpha: DEFAULT_ALPHA.outline,
	maskAlpha: DEFAULT_ALPHA.masks,
	pointed: 'highlight',
	without: [],
};

export type { LinkEdge };

/** A name chip (`docs/design/renderer.md` §2.4): the class of a shape, or of a group (a track, a multi-part object) as
 *  one chip, drawn above the top left of its box (`x`, `y`, image units) and selecting `row` when clicked. */
export interface NameChip {
	row: number;
	x: number;
	y: number;
	text: string;
}

/** Where a chip over a box whose top left is (`minX`, `minY`) sits, in image units: above that corner, kept in the
 *  view `view` at `scale` CSS pixels a unit. */
function chipPlace(
	minX: number,
	minY: number,
	view: ViewportBounds,
	scale: number,
): { x: number; y: number } {
	return { x: Math.max(minX, view.x), y: Math.max(minY, view.y + CHIP_PX / scale) };
}

/** The most chips on screen, and the width on screen, in CSS pixels, a shape or a group's box needs for one. */
const MAX_CHIPS = 256;
const CHIP_MIN_PX = 48;
/** How far past a selected shape's box its handles are pressed, in CSS pixels (`HIT_THRESHOLD_PX`): no chip is placed
 *  there. */
const CHIP_CLEAR_PX = HIT_THRESHOLD_PX + 1;
/** A chip's height, and the gap between it and its box's top, in CSS pixels (`NameChips.svelte` draws it so): the gap
 *  is past the reach of a selected shape's handles and of a pick beyond a drawn outline, so a shape's own chip never
 *  covers its handles nor takes a press meant for its edge. */
export const CHIP_HEIGHT_PX = 18;
export const CHIP_GAP_PX = CHIP_CLEAR_PX + 1;
/** The room a chip takes above its box, which keeps one whose box's top is above the view inside it. */
const CHIP_PX = CHIP_HEIGHT_PX + CHIP_GAP_PX;

/** The part of the image stage a layer of shapes needs: a place among its layers, and a frame asked for. */
export interface ShapeStage {
	addLayer(layer: StageLayer): () => void;
	requestDraw(): void;
	/** Draw a frame now, in this task. */
	draw(): void;
}

/**
 * A label table's shapes over the image stage's picture.
 *
 * Boxes, keypoints, the translucent outlines of polygons and lines, polygon fills and the links between shapes are
 * drawn by the workbench's own renderer, a layer of the stage (`#lib/gpu/draw/shape-layer.ts`), from the table's
 * columns: the base batch packed from every row largest first, the delta batch of the rows an edit moved
 * since, each with its polygons cut into triangles, and the 8-byte style table a row (`docs/design/renderer.md` §2.4,
 * §2.6). A change of status, a hidden layer or a delete writes those 8 bytes; an edit's geometry goes to the delta; the
 * base is packed again only when another table is read or the app is idle after an edit (`idle-fold.ts`), and its
 * fills are cut in a task of their own after the frame that draws its outlines. Outlines are as wide on screen at every
 * zoom. A video's tracks are their stretches between keyframes, packed when the tracks change and drawn at the playhead
 * by the GPU (`setTracks`, `setTime`), so a playing frame writes its time and nothing else. The links are packed again
 * when they change or a row at either end of one does. The brush masks are on the
 * same layer, from one atlas in one draw (`#lib/gpu/labels/masks.ts`), painted by a worker when they come within reach
 * of the view.
 *
 * Hover and selection are 8 bytes of style a row changed, drawn in the highlight colour (`setHovered`, `setSelected`).
 * The name chips over the shapes (`nameChips`, `NameChips.svelte`) are chosen when the app is idle after the view, the
 * table or a row that has or would have one changed, and handed to the page that draws them (`showChips`).
 */
export class AnnotationLayer {
	/** The stage's view: its zoom is CSS pixels to an image unit. */
	private readonly stageView: { readonly zoom: number };
	private stage: ShapeStage;
	/** The performance readout's meter (`@workbench/gpu/frame`), told what each frame drew under `meterName`; null while
	 *  the readout is off, which adds nothing. */
	meter: FrameMeter | null = null;
	meterName = 'shapes';
	/** The opening of the item this layer draws, marked as the layer gets on (`@workbench/gpu/perf`); null while the
	 *  readout is off, and on a layer that is not the item's own. */
	opening: OpenSpan | null = null;
	/** The opening whose shapes' first frame is drawn: its masks may be ready with that frame or any after it. */
	private drawnOpening: OpenSpan | null = null;
	/** The opening whose table the mask pass has run over: what it paints is known. */
	private maskedOpening: OpenSpan | null = null;
	/** The opening whose base's fills are drawn. */
	private filledOpening: OpenSpan | null = null;
	private colorFn: ColorFn;
	private style: AnnotationStyle;
	/** Whether what is drawn changed since the last sync. */
	private stale = false;
	private get dirty(): boolean {
		return this.stale;
	}
	/** With the readout on, a change made while a pointer's release is handled is that release's edit. */
	private set dirty(value: boolean) {
		this.stale = value;
		if (value) this.meter?.changed();
	}

	// ── The workbench's own renderer ──
	private readonly shapes: ShapeLayer;
	private readonly removeLayer: () => void;
	private readonly scene = new Scene();
	/** The style table as the next frame draws it (`style.ts`), two words a row, written in place. */
	private styleWords = new Uint32Array(0);
	/** What the next frame packs again: the base (another table) and the delta (an edit, a track). */
	private baseStale = false;
	private deltaStale = false;
	/** The rows whose style the next frame writes again, or every row (`restyleAll`). */
	private restyle = new Set<number>();
	private restyleAll = false;
	/** The rows of the style table written since the layer took it last, or null for any row (`ShapeFrame.restyled`). */
	private restyled: Set<number> | null = new Set();
	/** The rows an overlay changed since the last sync, whose hidden flag, style and mask the sync brings up to date;
	 *  every row when `touchedAll`. A shape drawn or edited touches its own row, so its sync reads no other. */
	private touched = new Set<number>();
	private touchedAll = false;
	/** The fold waiting for the app to be idle, which cancels it. */
	private cancelFold: (() => void) | null = null;
	/** Whether the work a table's first frame does not wait for (its fills, its pick index) is asked of a task after it. */
	private afterFirstAsked = false;
	private destroyed = false;

	// ── Links ──
	/** Typed edges to draw, as ROW INDICES. The caller owns the id→index mapping: this layer knows rows by position and
	 *  has never known what an annotation is called. */
	private links: LinkEdge[] = [];
	/** The rows at either end of a link: a change to one packs the links again. */
	private linkEnds = new Set<number>();
	private linkRecords: PackedLinks = packLinks([], () => null);
	private linksStale = false;
	/** The links of the dragged row moved with it since the last frame: only their records are drawn anew. */
	private linksMoved = false;

	// ── Brush masks ──
	private readonly masks: LabelMasks;

	// ── Hover and selection: each a flag of the rows' style ──
	private hovered: number | null = null;
	private selected = new Set<number>();
	/** The row whose shape an editor is dragging, drawn dimmed where it was. */
	private dragged: number | null = null;
	/** Where the editor has the dragged row now, which its links are drawn to until the release writes it there. */
	private draggedAt: { x: number; y: number; w: number; h: number } | null = null;
	/** The links at either end of which the dragged row is, by their place in `links`. */
	private draggedLinks: number[] = [];

	// ── Name chips ──
	/** The page that draws the chips: told the chips chosen, when the app is idle after the view, the table or a row
	 *  that has or would have one changed, and the measure of a chip's width on screen for its text, in CSS pixels, in
	 *  the font it draws them in. Given together (`showChips`), so no chip is placed by a guess at its width; a layer
	 *  with none chooses none. */
	private chips: {
		readonly tell: (chips: NameChip[]) => void;
		readonly width: (text: string) => number;
	} | null = null;
	private cancelChips: (() => void) | null = null;
	/** The view, in image units. */
	private view: ViewportBounds | null = null;
	/** Every row a chip stands for now (each member of a chipped group), to the chip's row and its members. */
	private chipped = new Map<
		number,
		{ readonly row: number; readonly members: readonly number[] }
	>();

	// ── The table's columns ──
	// Read once per table (`readLabelColumns`), and for rows appended to it only those (`appendLabelColumns`): the floats
	// are views of the Arrow buffers, the text columns small integer codes, the polygons one offsets and one values array.
	private cachedTable: Table | null = null;
	private table: Table | null = null;
	private columns: LabelColumns | null = null;
	private numRows = 0;
	private xArr: Float32Array = new Float32Array(0);
	private yArr: Float32Array = new Float32Array(0);
	private wArr: Float32Array = new Float32Array(0);
	private hArr: Float32Array = new Float32Array(0);
	/** Each row's kind (`KIND_*`), and the engine's name of its shape type by code. */
	private kinds: Uint8Array = new Uint8Array(0);
	private shapeNames: string[] = [];
	/** Each row's status, by code; `setFieldOverride` writes an edit's into it. */
	private statusCodes: Codes = { codes: new Uint32Array(0), names: [] };
	/** A row's polygon as the array the editors are given, made the first time it is asked for. */
	private polygonCache: (number[] | null | undefined)[] = [];
	/** The index picks ask (`shape-index.ts`), built when a table is read, after its columns, and again when the app is
	 *  idle after shapes were appended (`askFold`); the rows past `indexedRows` are asked of every pick. */
	private shapeIndex: ShapeIndex | null = null;
	private indexedRows = 0;

	// ── Group-by column ──
	// Read again when the table or the group-by column changes.
	private cachedGroupByCol = '';
	private groupCodes: Codes = { codes: new Uint32Array(0), names: [] };

	// ── Hidden mask ──
	// Reused allocation — only grows, never shrinks (avoids GC churn).
	private hiddenMask: Uint8Array = new Uint8Array(0);

	/** The field edits written over this table's codes (`setFieldOverride`), by field and row: a group-by column read
	 *  again from the table takes its own back. Kept while the table only grows. */
	private fieldEdits = new Map<string, Map<number, string>>();

	// Dirty overlay — local edits that override Arrow table values
	private dirtyOverrides = new Map<
		number,
		{
			x: number;
			y: number;
			w: number;
			h: number;
			polygon: number[];
		}
	>();

	// ── A video's time ──
	// Its tracks, drawn by their stretches on the GPU at the playhead (`packSegments`), so a frame that moves the playhead
	// writes its time and nothing else; each keyframe row is drawn by its track alone (`STYLE_TRACKED`). A track's box at
	// the playhead is worked out on the CPU only when it is asked for (a pick, the editor's handles, a link's end), never
	// per frame, and is display state, never an edit: it is no override and rides no save. The shapes pinned to one frame
	// (a polygon, a point) are drawn on that frame alone.
	private tracks: readonly Track[] = [];
	/** Each keyframe row's track. */
	private trackOf = new Map<number, Track>();
	/** The groups of the tracks the person hid. */
	private hiddenTracks: ReadonlySet<string> = new Set();
	private trackRecords: Packed = packSegments([]);
	/** Each pinned row's frame, and the rows pinned to each frame. */
	private pinned: ReadonlyMap<number, number> = new Map();
	private pinnedAt = new Map<number, number[]>();
	/** The playhead, a whole unit of the item's time base. */
	private time = 0;
	/** The box of each track present at the playhead, by the keyframe row that stands for it there; null until asked. */
	private shown: Map<number, Box> | null = null;

	// Locally-deleted rows, by row INDEX — the same shape as every other overlay here. The Arrow table is immutable and
	// only replaced on reload, so a delete is this overlay until then: the canvas and the sidebar give one answer at once.
	private deletedRows: Set<number> = new Set();

	/** How the rows are drawn by what they hold (`setLayerConfig`), and the kinds not drawn (`AnnotationStyle.without`). */
	private config: LayerConfig = { classes: new Map(), column: 'label', layers: new Map() };
	private without: Uint8Array;

	constructor(
		view: { readonly zoom: number },
		stage: ShapeStage,
		{
			colorFn,
			style,
			paintAhead = true,
		}: {
			colorFn?: ColorFn;
			style?: Partial<AnnotationStyle>;
			/** Start the mask painter with the layer, before its table arrives (the item's own layer), rather than when
			 *  its first mask is painted (compare's, which holds none until a version is compared). */
			paintAhead?: boolean;
		} = {},
	) {
		this.stageView = view;
		this.stage = stage;
		this.colorFn = colorFn ?? (() => DEFAULT_LAYER_COLOUR);
		this.style = { ...DEFAULT_STYLE, ...style };
		this.without = kindsOf(this.style.without);
		this.masks = new LabelMasks({
			box: (i, out) => this.boxOf(i, out),
			changed: () => this.stage.requestDraw(),
			paintAhead,
		});
		this.shapes = new ShapeLayer({
			name: this.meterName,
			look: this.look(),
			produce: () => this.produce(),
			requestDraw: () => this.stage.requestDraw(),
			meter: () => this.meter,
			masksLost: () => this.masks.lost(),
		});
		this.removeLayer = stage.addLayer(this.shapes);
	}

	private look(): ShapeLook {
		const { strokeWidth, strokeAlpha, fillAlpha, maskAlpha, pointed } = this.style;
		return { strokePx: strokeWidth, strokeAlpha, fillAlpha, maskAlpha, pointed };
	}

	/** Draw the shapes as `style` says from the next frame on: one uniform written, no row read and nothing packed again,
	 *  but for another set of shape types left out, which is every row's flag. */
	setStyle(style: Partial<AnnotationStyle>): void {
		const { without } = this.style;
		this.style = { ...this.style, ...style };
		this.shapes.setLook(this.look());
		this.stage.requestDraw();
		if (this.style.without === without) return;
		this.without = kindsOf(this.style.without);
		this.touchedAll = true;
		this.dirty = true;
		this.sync();
	}

	load(table: Table): void {
		this.table = table;
		this.dirty = true;
	}

	/** Set a dirty override for a specific row (local edit, no table rebuild) */
	setOverride(
		index: number,
		geo: { x: number; y: number; w: number; h: number; polygon: number[] },
	): void {
		this.dirtyOverrides.set(index, geo);
		this.touched.add(index);
		this.deltaStale = true;
		this.dirty = true;
	}

	/** Drop row `index`'s geometry edit: it is drawn from the table's geometry again. */
	clearOverride(index: number): void {
		if (!this.dirtyOverrides.delete(index)) return;
		this.touched.add(index);
		this.deltaStale = true;
		this.dirty = true;
	}

	/** Clear all dirty overrides (after save) */
	clearOverrides(): void {
		for (const i of this.dirtyOverrides.keys()) this.touched.add(i);
		this.dirtyOverrides.clear();
		this.deltaStale = true;
	}

	/**
	 * A video's tracks (indices of the CURRENT table; the caller hands them again after a reload), the groups of those
	 * the person hid, and the rows pinned to one frame each: called when they change, never per frame. The stretches are
	 * packed again whole, and the layer uploads the words that differ from what the GPU holds, so a keyframe moved writes
	 * its two stretches; the rows whose part changed write their 8 bytes of style.
	 */
	setTracks(
		tracks: readonly Track[],
		hidden: ReadonlySet<string>,
		pinned: ReadonlyMap<number, number>,
	): void {
		const trackOf = new Map<number, Track>();
		for (const track of tracks) for (const kf of track.keyframes) trackOf.set(kf.index, track);
		const part = (i: number, of: ReadonlyMap<number, Track>, hid: ReadonlySet<string>) => {
			const track = of.get(i);
			return track ? (hid.has(track.group) ? -2 : -1) : (pinned.get(i) ?? -3);
		};
		for (const rows of [this.trackOf.keys(), trackOf.keys(), this.pinned.keys(), pinned.keys()])
			for (const i of rows) {
				const was = this.trackOf.has(i)
					? part(i, this.trackOf, this.hiddenTracks)
					: (this.pinned.get(i) ?? -3);
				if (was !== part(i, trackOf, hidden)) this.touched.add(i);
			}
		this.tracks = tracks;
		this.trackOf = trackOf;
		this.hiddenTracks = new Set(hidden);
		this.pinned = new Map(pinned);
		this.pinnedAt = new Map();
		for (const [i, unit] of pinned) {
			const at = this.pinnedAt.get(unit);
			if (at) at.push(i);
			else this.pinnedAt.set(unit, [i]);
		}
		this.trackRecords = packSegments(tracks.flatMap(segmentsOf));
		this.shown = null;
		if (this.links.length > 0) this.linksStale = true;
		this.dirty = true;
	}

	/** The playhead moved to unit `unit`: the tracks are drawn there from the stretches the GPU holds, and the next frame
	 *  writes the time alone; the shapes pinned to the frame left and the one reached write their 8 bytes of style, and a
	 *  link with an end on a track is packed again. Whoever moves it moves all of these: nothing waits for a `sync`. */
	setTime(unit: number): void {
		if (unit === this.time) return;
		for (const at of [this.time, unit])
			for (const i of this.pinnedAt.get(at) ?? []) this.touched.add(i);
		this.time = unit;
		this.shown = null;
		if (this.touched.size > 0) this.dirty = true;
		if (this.links.length > 0 && this.trackOf.size > 0) {
			for (const i of this.linkEnds)
				if (this.trackOf.has(i)) {
					this.linksStale = true;
					break;
				}
		}
		this.sync();
		this.stage.requestDraw();
	}

	/** The box of each track present at the playhead, by the keyframe row that stands for it there (`keyframeShown`):
	 *  worked out when first asked after the playhead or the tracks moved. */
	private shownBoxes(): Map<number, Box> {
		if (this.shown !== null) return this.shown;
		const shown = new Map<number, Box>();
		for (const track of this.tracks) {
			if (this.hiddenTracks.has(track.group)) continue;
			const box = boxAt(track, this.time);
			const kf = box ? keyframeShown(track, this.time) : undefined;
			if (box && kf && !this.deletedRows.has(kf.index)) shown.set(kf.index, box);
		}
		this.shown = shown;
		return shown;
	}

	/** Hide a row locally, because it is queued for deletion: drawn nowhere and never picked, until the table is read
	 *  again. */
	setDeleted(index: number): void {
		this.deletedRows.add(index);
		this.shown = null;
		this.touched.add(index);
		this.dirty = true;
	}

	/** Drop the local delete overlay — the reloaded table is authoritative.
	 *
	 *  Must be called whenever the table is replaced, or a stale INDEX would hide an unrelated row:
	 *  the overlay is positional, and a reload renumbers everything. */
	clearDeleted(): void {
		if (this.deletedRows.size === 0) return;
		for (const i of this.deletedRows) this.touched.add(i);
		this.deletedRows.clear();
		this.shown = null;
		this.dirty = true;
	}

	/** Un-hide ONE locally-deleted row — the undo of {@link setDeleted}. Undoing one delete must not resurrect the
	 *  others. */
	unsetDeleted(index: number): void {
		if (!this.deletedRows.delete(index)) return;
		this.shown = null;
		this.touched.add(index);
		this.dirty = true;
	}

	/** The view moved: the frame that draws it paints the masks that came within reach of it, if any waits. The shapes
	 *  need nothing: the view is the stage's uniform. */
	setViewport(bounds: ViewportBounds): void {
		this.masks.view(bounds);
		this.view = bounds;
		// Asked anew from this view: the bound on the wait for an idle moment counts from the last change of the view, so
		// on a busy page the chips are not chosen in the middle of a pan or a zoom, for a view that is already gone.
		this.cancelChips?.();
		this.cancelChips = null;
		this.askChips();
	}

	/** Draw the chips on the page through `tell`, each measured by `width`: the chips are chosen for the view now. */
	showChips(tell: (chips: NameChip[]) => void, width: (text: string) => number): void {
		this.chips = { tell, width };
		this.askChips();
	}

	/** The chips' measure changed (the font they are drawn in has loaded): they are chosen again by it. */
	measureChipsAgain(): void {
		this.askChips();
	}

	/**
	 * A field edit (label, status, group, source, or the column the layers are grouped by) written over the codes it is
	 * drawn and chipped from, with no column read again: its colour, its layer and its chip follow it. An edit of
	 * `shape_type` is the kind the row is drawn and picked as with the geometry set beside it (`setOverride`), which is
	 * what the scene packs a row again for (`Scene.settle`).
	 */
	setFieldOverride(index: number, field: string, value: string): void {
		const columns = this.columns;
		if (columns === null || index >= columns.numRows) return;
		let edits = this.fieldEdits.get(field);
		if (edits === undefined) {
			edits = new Map();
			this.fieldEdits.set(field, edits);
		}
		edits.set(index, value);
		if (field === 'shape_type') this.kinds[index] = kindOf(engineShape(value));
		const coded = new Set<Codes>();
		if (field === 'status') coded.add(this.statusCodes);
		const read = READ_CODES[field];
		if (read !== undefined) coded.add(columns[read]);
		if (field === this.config.column) coded.add(this.groupCodes);
		if (coded.size === 0) return;
		for (const codes of coded) codes.codes[index] = codeOf(codes, value);
		this.touched.add(index);
		this.dirty = true;
	}

	/** Draw the rows by what they hold as `config` says, kept as given: every row's 8 bytes of style are made again, and the
	 *  ones that differ uploaded. */
	setLayerConfig(config: LayerConfig): void {
		this.config = config;
		this.touchedAll = true;
		this.dirty = true;
		this.sync();
	}

	/**
	 * Bring what is drawn to what the overlays say, when anything changed: the columns when another table was loaded
	 * (only the appended rows when it grew), the rows hidden, the mask pass, and a frame of the stage asked for. Another
	 * table, another group-by column or another layer configuration is read whole; otherwise only the rows an overlay
	 * changed and the rows appended are read (`touched`), so a shape drawn or edited costs its own rows. The shapes are
	 * packed as that frame records its pass (`produce`), the links with them when one of their rows changed, and the
	 * masks' records and texels with them.
	 */
	sync(): void {
		if (!this.table || !this.dirty) return;
		this.stale = false;
		let began = this.meter ? performance.now() : 0;

		const table = this.table;
		const previousRows = this.numRows;
		this.numRows = table.numRows;
		this.rows.numRows = table.numRows;
		const numRows = this.numRows;
		let all = this.touchedAll;
		const touched = this.touched;
		this.touchedAll = false;
		this.touched = new Set();
		const groupColumn = this.cachedGroupByCol;
		/** The first batch of the rows a table that grew appended, or null. */
		let appendedAt: number | null = null;
		let newTable = false;

		// ── The table's columns ──
		if (table !== this.cachedTable) {
			newTable = true;
			const was = this.cachedTable;
			const previous = this.columns;
			const appended = previous !== null && was !== null && appendedTo(was, table);
			this.cachedTable = table;
			const columns = appended
				? appendLabelColumns(previous, table, was.batches.length)
				: readLabelColumns(table);
			this.columns = columns;
			this.xArr = columns.x;
			this.yArr = columns.y;
			this.wArr = columns.width;
			this.hArr = columns.height;
			this.statusCodes = columns.status;
			this.shapeNames = columns.shapeType.names.map(engineShape);
			const kindByCode = Uint8Array.from(this.shapeNames, kindOf);
			const shapeCodes = columns.shapeType.codes;
			const from = appended ? previousRows : 0;
			const kinds = new Uint8Array(numRows);
			if (appended) kinds.set(this.kinds.subarray(0, from));
			this.kinds = kinds;
			for (let i = from; i < numRows; i++) kinds[i] = kindByCode[shapeCodes[i]!]!;
			rowsRead(numRows - from);
			// The masks of the rows a table that grew appended wait to be painted; another table keeps each mask a row of
			// it holds the same.
			this.masks.read(columns, appended ? from : null);
			const cache = this.polygonCache;
			this.polygonCache = appended ? cache : [];
			this.polygonCache.length = numRows;
			this.opening?.mark('columns read');

			if (appended) {
				appendedAt = was.batches.length;
				// Rows appended are the delta's, and every pick's, until the app is idle (`askFold`); every row before them
				// is where it was.
				this.deltaStale = true;
				for (let i = from; i < numRows; i++) touched.add(i);
			} else {
				all = true;
				this.fieldEdits.clear();
				// Picks ask every row until the index is built, in a task after the first frame (`afterFirst`).
				this.shapeIndex = null;
				this.indexedRows = 0;
				this.baseStale = true;
			}
		}

		// ── The group-by column ──
		// A column read with the table is its codes, every field edit written over them; another is read from the table
		// when it is chosen or another table is read, the edits of it put back, and only for the rows appended when the
		// table grew.
		const { column } = this.config;
		const read = READ_CODES[column];
		if (read !== undefined && this.columns !== null) this.groupCodes = this.columns[read];
		else if (column !== groupColumn || newTable) {
			if (column === groupColumn && appendedAt !== null) {
				const added = numRows - previousRows;
				const vector = new Table(table.batches.slice(appendedAt)).getChild(column);
				this.groupCodes = appendCodes(this.groupCodes, readCodes(vector, added, '', column));
				rowsRead(added);
			} else {
				const codes = readCodes(table.getChild(column), numRows, '', column);
				for (const [i, value] of this.fieldEdits.get(column) ?? [])
					if (i < numRows) codes.codes[i] = codeOf(codes, value);
				this.groupCodes = codes;
				rowsRead(numRows);
			}
		}
		this.cachedGroupByCol = column;
		if (column !== groupColumn) all = true;

		// ── The rows not drawn ──
		// What the person left out, a local delete and a track's keyframe another row stands for ride one mask: drawing (the
		// masks' too, through the style table) and picking read it.
		if (this.hiddenMask.length < numRows) {
			const grown = new Uint8Array(numRows + (numRows >> 2));
			grown.set(this.hiddenMask);
			this.hiddenMask = grown;
		}
		const leftOut = this.leftOut();
		if (all) {
			for (let i = 0; i < numRows; i++) this.hiddenMask[i] = leftOut(i);
			for (const i of this.deletedRows) {
				if (i < numRows) this.hiddenMask[i] = 1;
			}
			for (const rows of [this.selected, this.trackOf.keys(), this.pinned.keys()])
				for (const i of rows) if (i < numRows) this.hiddenMask[i] = this.hiddenOf(i, leftOut);
			rowsRead(numRows);
			this.restyleAll = true;
		} else {
			for (const i of touched) {
				if (i >= numRows) continue;
				this.hiddenMask[i] = this.hiddenOf(i, leftOut);
				this.restyle.add(i);
			}
			rowsRead(touched.size);
		}
		if (this.links.length > 0 && (all || [...touched].some((i) => this.linkEnds.has(i))))
			this.linksStale = true;

		// Another table's shapes are drawn in the task after the one that read it, which no other task waits behind: its
		// columns and its packing would be one task too long on an item of thousands, and an animation frame would wait
		// behind the page reacting to the rows (`ImageViewer` hands them to the panels a task later still).
		if (this.baseStale) {
			this.meter?.carry(began);
			void nextTask().then(() => {
				if (this.destroyed || !this.baseStale) return;
				this.meter?.begin();
				this.stage.draw();
			});
			began = this.meter ? performance.now() : 0;
		}

		// ── The masks ──
		// Each one drawn at its row's box now; those waiting within reach sent to be painted.
		this.masks.touch(touched);
		if (this.masks.wanted) this.masks.pass();
		// The work here is the next frame's: it is carried into its prepare.
		this.meter?.carry(began);
		this.stage.requestDraw();
		// After the mask pass has sent what it paints: an opening with none within reach is settled with this frame.
		this.maskedOpening = this.opening;
		this.markSettling();
		if (all || this.chipsTouched(touched)) this.askChips();
	}

	/** Whether a row changed has a chip, or would have one: the chips are chosen again. */
	private chipsTouched(touched: ReadonlySet<number>): boolean {
		if (this.chips === null) return false;
		const view = this.view;
		const scale = this.stageView.zoom || 1;
		const box = this.chipBox;
		for (const i of touched) {
			if (this.chipped.has(i)) return true;
			if (view === null || i >= this.numRows || this.hiddenMask[i]) continue;
			this.boxOf(i, box);
			if (box.w * scale >= CHIP_MIN_PX && overlaps(box, view)) return true;
		}
		return false;
	}

	private readonly chipBox: MaskBox = { x: 0, y: 0, w: 0, h: 0 };

	/** The chips told last. */
	private shownChips: NameChip[] = [];

	/** Choose the chips when the app is next idle. */
	private askChips(): void {
		if (this.chips === null || this.cancelChips !== null) return;
		this.cancelChips = whenIdle(() => {
			this.cancelChips = null;
			this.shownChips = this.nameChips();
			this.chips?.tell(this.shownChips);
		});
	}

	/** In CSS pixels of the image's own origin at `scale`: the selected shapes' boxes with the reach of their handles,
	 *  where no chip may be. */
	private selectionReach(scale: number): ScreenRect[] {
		const box = this.chipBox;
		const reach: ScreenRect[] = [];
		for (const i of this.selected) {
			if (i >= this.numRows || this.isHidden(i)) continue;
			this.chipBoxOf(i, box);
			reach.push({
				left: box.x * scale - CHIP_CLEAR_PX,
				top: box.y * scale - CHIP_CLEAR_PX,
				right: (box.x + box.w) * scale + CHIP_CLEAR_PX,
				bottom: (box.y + box.h) * scale + CHIP_CLEAR_PX,
			});
		}
		return reach;
	}

	/** Where a chip of `text` placed at (`x`, `y`) is, in CSS pixels of the image's own origin at `scale`, `width` wide. */
	private chipRect(x: number, y: number, width: number, scale: number): ScreenRect {
		const bottom = y * scale - CHIP_GAP_PX;
		return { left: x * scale, top: bottom - CHIP_HEIGHT_PX, right: x * scale + width, bottom };
	}

	/**
	 * The chips on screen (`docs/design/renderer.md` §2.4): one a group of the `group` column, over the box of its
	 * members drawn here, and one a shape in no group; each whose box is at least `CHIP_MIN_PX` wide on screen, the
	 * widest first, at most `MAX_CHIPS`. A chip that would cover another chip kept before it, or the selected shapes and
	 * the handles around them, is left out, so the larger shape keeps its chip and every handle takes its press. The rows
	 * asked are those near the view (`pickSource`), each read once.
	 */
	nameChips(): NameChip[] {
		const view = this.view;
		const columns = this.columns;
		const measure = this.chips?.width;
		const scale = this.stageView.zoom || 1;
		this.chipped = new Map();
		if (view === null || columns === null || measure === undefined) return [];
		const near = this.pickSource.near(view.x, view.y, view.x + view.width, view.y + view.height);
		// The dragged row is where the editor has it, which may be near the view when its own place is not.
		if (this.dragged !== null && this.draggedAt !== null && !near.includes(this.dragged))
			near.push(this.dragged);
		rowsRead(near.length);
		const { codes: groupCodes, names: groupNames } = columns.group;
		type Gathered = {
			row: number;
			members: number[];
			minX: number;
			minY: number;
			maxX: number;
			maxY: number;
		};
		const gathered = new Map<number, Gathered>();
		const box = this.chipBox;
		for (const i of near) {
			if (i >= this.numRows || this.hiddenMask[i]) continue;
			this.chipBoxOf(i, box);
			if (!overlaps(box, view)) continue;
			const code = groupCodes[i]!;
			const key = groupNames[code] ? code : -1 - i;
			const held = gathered.get(key);
			if (held === undefined) {
				gathered.set(key, {
					row: i,
					members: [i],
					minX: box.x,
					minY: box.y,
					maxX: box.x + box.w,
					maxY: box.y + box.h,
				});
				continue;
			}
			held.members.push(i);
			held.row = Math.min(held.row, i);
			held.minX = Math.min(held.minX, box.x);
			held.minY = Math.min(held.minY, box.y);
			held.maxX = Math.max(held.maxX, box.x + box.w);
			held.maxY = Math.max(held.maxY, box.y + box.h);
		}
		const candidates = [...gathered.values()].filter(
			(g) => (g.maxX - g.minX) * scale >= CHIP_MIN_PX,
		);
		candidates.sort((a, b) => b.maxX - b.minX - (a.maxX - a.minX) || a.row - b.row);
		// The selected shapes with the reach of their handles, and the chips kept.
		const taken = this.selectionReach(scale);
		const { codes: labelCodes, names: labelNames } = columns.label;
		const chips: NameChip[] = [];
		for (const g of candidates) {
			if (chips.length === MAX_CHIPS) break;
			const text = labelNames[labelCodes[g.row]!] || 'no class';
			const { x, y } = chipPlace(g.minX, g.minY, view, scale);
			const rect = this.chipRect(x, y, measure(text), scale);
			if (taken.some((other) => intersects(rect, other))) continue;
			taken.push(rect);
			const held = { row: g.row, members: g.members };
			for (const i of g.members) this.chipped.set(i, held);
			chips.push({ row: g.row, x, y, text });
		}
		return chips;
	}

	/** What answers whether the person left a row out (1), its class, its layer or its kind of shape, from the columns and
	 *  the looks as they are now. */
	private leftOut(): (i: number) => number {
		const columns = this.columns;
		if (columns === null) return () => 0;
		const { classes, layers } = this.styleLookups(columns);
		const { without, kinds } = this;
		const labels = columns.label.codes;
		const groups = this.groupCodes.codes;
		return (i) => without[kinds[i]!]! | classes.hidden[labels[i]!]! | layers.hidden[groups[i]!]!;
	}

	/** Whether row `i` is left undrawn: deleted here, its track hidden, pinned to another frame than the playhead's, or left
	 *  out by the person, but while it is selected: what a person works on is seen. */
	private hiddenOf(i: number, leftOut: (i: number) => number): number {
		if (this.deletedRows.has(i)) return 1;
		const track = this.trackOf.get(i);
		if (track && this.hiddenTracks.has(track.group)) return 1;
		const frame = this.pinned.get(i);
		if (frame !== undefined && frame !== this.time) return 1;
		return this.selected.has(i) ? 0 : leftOut(i);
	}

	/**
	 * What the frame draws (`ShapeLayer`), packed now, as the frame records its pass: the base when another table was
	 * read, the delta when an edit moved a row, and the style of the rows that changed (of every row when
	 * another table, column or configuration was read), each only when it changed.
	 */
	private produce(): ShapeFrame {
		let built = false;
		let whole = false;
		// A moved view paints the masks that came within reach, when any waits.
		if (this.masks.wanted) this.masks.pass();
		if (this.baseStale && this.columns !== null) {
			this.scene.rebuild(this.rows, this.dirtyOverrides);
			rowsRead(this.numRows);
			this.baseStale = false;
			this.askAfterFirst();
			this.deltaStale = true;
			this.restyleAll = true;
			built = true;
		}
		if (this.deltaStale) {
			// A row that leaves the delta or joins it changes its `superseded` style.
			for (const i of this.scene.deltaRows) this.restyle.add(i);
			this.scene.settle(this.rows, this.dirtyOverrides);
			for (const i of this.scene.deltaRows) this.restyle.add(i);
			rowsRead(this.scene.deltaRows.size);
			this.deltaStale = false;
			built = true;
			this.askFold();
		}
		if (this.restyleAll) {
			this.writeStyle(null);
			this.restyleAll = false;
			this.restyle.clear();
			this.restyled = null;
			built = true;
			whole = true;
		} else if (this.restyle.size > 0) {
			this.writeStyle(this.restyle);
			if (this.restyled !== null) for (const i of this.restyle) this.restyled.add(i);
			this.restyle.clear();
			built = true;
		}
		if (this.linksMoved && !this.linksStale) {
			const moved = movedLinks(this.linkRecords, this.links, this.draggedLinks, this.linkEnd);
			if (moved === null) this.linksStale = true;
			else this.linkRecords = moved;
			built = true;
		}
		this.linksMoved = false;
		if (this.linksStale) {
			this.linkRecords = packLinks(this.links, this.linkEnd);
			this.linksStale = false;
			built = true;
		}
		const meter = this.meter;
		if (built && meter) {
			meter.rebuilt();
			if (whole) this.countDrawn(meter);
		}
		this.markOpening();
		this.markFilled();
		const masks = this.masks.frame();
		if (meter)
			for (const [name, n] of Object.entries(this.masks.counts()))
				meter.count(`${this.meterName}: ${name}`, n);
		this.markSettling();
		const frame: ShapeFrame = {
			base: this.scene.base,
			delta: this.scene.delta,
			baseFill: this.scene.baseFill,
			deltaFill: this.scene.deltaFill,
			tracks: this.trackRecords,
			playhead: this.time,
			links: this.linkRecords,
			style: this.styleWords,
			rows: this.numRows,
			restyled: this.restyled,
			masks,
		};
		this.restyled = new Set();
		return frame;
	}

	/** The style table's 8 bytes of each of `rows` (of every row, for null): its colour (its layer's, else its class's, else
	 *  its status's) with its class's and its layer's opacity, hidden, superseded by the delta, selected, hovered, and a
	 *  model's proposal. Written in place; the layer uploads the rows that differ from what the GPU holds. */
	private writeStyle(rows: Iterable<number> | null): void {
		const numRows = this.numRows;
		if (this.styleWords.length < numRows * STYLE_WORDS) {
			const grown = new Uint32Array(Math.max(64, numRows + (numRows >> 2)) * STYLE_WORDS);
			grown.set(this.styleWords);
			this.styleWords = grown;
		}
		const words = this.styleWords;
		const columns = this.columns;
		if (columns === null) return;
		const { classes, layers, statusColour, predicted, modelMade } = this.styleLookups(columns);
		const labelCodes = columns.label.codes;
		const groupCodes = this.groupCodes.codes;
		const statusCodes = this.statusCodes.codes;
		const sourceCodes = columns.source.codes;
		const scene = this.scene;
		const write = (i: number): void => {
			const label = labelCodes[i]!;
			const layer = groupCodes[i]!;
			const status = statusCodes[i]!;
			const own = layers.colour[layer] ?? classes.colour[label] ?? statusColour[status]!;
			const alpha = classes.opacity[label]! * layers.opacity[layer]!;
			let flags = 0;
			if (this.hiddenMask[i]) flags |= STYLE_HIDDEN;
			if (scene.superseded(i)) flags |= STYLE_SUPERSEDED;
			if (i === this.dragged) flags |= STYLE_DIMMED;
			else if (this.selected.has(i)) flags |= STYLE_SELECTED;
			if (i === this.hovered) flags |= STYLE_HOVERED;
			if (predicted[status] && modelMade[sourceCodes[i]!]) flags |= STYLE_PROPOSAL;
			if (this.trackOf.has(i)) flags |= STYLE_TRACKED;
			words[i * STYLE_WORDS] = colourWord(own, Math.round(alpha * 255));
			words[i * STYLE_WORDS + 1] = flags;
		};
		if (rows === null) {
			for (let i = 0; i < numRows; i++) write(i);
			rowsRead(numRows);
			return;
		}
		let read = 0;
		for (const i of rows) {
			if (i >= numRows) continue;
			write(i);
			read += 1;
		}
		rowsRead(read);
	}

	/** What a row's style is read from, by the code of its class, its layer, its status and its source: made again only when
	 *  a name was coded since, another column or table was read, or what is set of the names changed. */
	private lookups: StyleLookups | null = null;

	private styleLookups(columns: LabelColumns): StyleLookups {
		const { label, source } = columns;
		const group = this.groupCodes;
		const status = this.statusCodes;
		const key = [
			label,
			label.names.length,
			group,
			group.names.length,
			status,
			status.names.length,
			source,
			source.names.length,
			this.config,
		];
		const held = this.lookups;
		if (held !== null && held.key.every((part, k) => part === key[k])) return held;
		const made = {
			key,
			classes: looksByCode(label, this.config.classes),
			layers: looksByCode(group, this.config.layers),
			statusColour: status.names.map((name) => this.colorFn(name)),
			predicted: Uint8Array.from(status.names, (name) => (name === 'prediction' ? 1 : 0)),
			modelMade: Uint8Array.from(source.names, (name) => (name.startsWith('model:') ? 1 : 0)),
		};
		this.lookups = made;
		return made;
	}

	/**
	 * What a table's first frame does not wait for, in a task after it, so neither the opening's task nor the frame holds
	 * the main thread for it: the base's polygon fills, drawn by the frame it asks for, and the pick index over the rows
	 * (until it is built a pick asks every row, as it asks the rows appended past an index).
	 */
	private askAfterFirst(): void {
		if (this.afterFirstAsked) return;
		this.afterFirstAsked = true;
		void nextTask().then(() => {
			this.afterFirstAsked = false;
			if (this.destroyed || this.columns === null) return;
			if (this.scene.fillsDue) {
				this.scene.cutFills();
				this.stage.requestDraw();
			}
			if (this.indexedRows < this.numRows) {
				this.shapeIndex = new ShapeIndex(this.xArr, this.yArr, this.wArr, this.hArr, this.numRows);
				this.indexedRows = this.numRows;
				rowsRead(this.numRows);
			}
		});
	}

	/** The app's next idle moment folds the edits' rows back into the base, in their place by area (`fold`). */
	private askFold(): void {
		if (this.cancelFold !== null || !this.scene.foldable) return;
		let cancelled = false;
		const cancelIdle = whenIdle((deadline) => {
			void this.fold(deadline, () => cancelled);
		});
		this.cancelFold = () => {
			cancelled = true;
			cancelIdle();
		};
	}

	/**
	 * The fold, step by step: the pick index over the rows appended since it was built, the base packed again from every
	 * row as it is now, its fills cut, and the base taken whole with the delta settled over it (the rows an edit moved
	 * while it was packed, or appended, stay the delta's, and another fold is asked for them). Each step runs in the idle
	 * moment while it lasts, else in a task of its own, so no task holds the main thread for all of it; another table
	 * read abandons it. The frame it asks for uploads the base.
	 */
	private async fold(first: IdleDeadline | null, cancelled: () => boolean): Promise<void> {
		let deadline = first;
		let folded = false;
		const gone = (): boolean =>
			cancelled() || this.destroyed || this.baseStale || this.columns === null;
		const next = async (): Promise<boolean> => {
			if (deadline === null || deadline.timeRemaining() <= 0) {
				deadline = null;
				await nextTask();
			}
			return !gone();
		};
		try {
			if (gone()) return;
			if (this.indexedRows < this.numRows) {
				this.shapeIndex = new ShapeIndex(this.xArr, this.yArr, this.wArr, this.hArr, this.numRows);
				this.indexedRows = this.numRows;
				rowsRead(this.numRows);
			}
			if (!(await next())) return;
			const staged = stageBase(this.rows, this.dirtyOverrides);
			rowsRead(staged.rows);
			if (!(await next())) return;
			cutStagedFills(staged);
			if (!(await next())) return;
			for (const i of this.scene.deltaRows) this.restyle.add(i);
			this.scene.adopt(staged);
			this.scene.settle(this.rows, this.dirtyOverrides);
			rowsRead(this.scene.deltaRows.size);
			for (const i of this.scene.deltaRows) this.restyle.add(i);
			if (this.meter) this.countDrawn(this.meter);
			this.stage.requestDraw();
			folded = true;
		} finally {
			if (!cancelled()) {
				this.cancelFold = null;
				// What an edit or an append moved while the base was packed is the next fold's.
				if (folded) this.askFold();
			}
		}
	}

	/** How row `i` is drawn by the shape renderer, from its kind and the geometry it has now. */
	private formOf(i: number): number {
		if (i < 0 || i >= this.numRows) return FORM_NONE;
		const kind = this.kinds[i];
		if (kind === KIND_MASK) return FORM_NONE;
		if (kind === KIND_POINT) return FORM_POINT;
		const override = this.dirtyOverrides.get(i);
		const length = override ? override.polygon.length : this.polygonLength(i);
		if (kind === KIND_LINE && length >= 4) return FORM_LINE;
		if (kind !== KIND_BOX && kind !== KIND_LINE && length >= 6) return FORM_POLYGON;
		const w = override ? override.w : this.wArr[i]!;
		const h = override ? override.h : this.hArr[i]!;
		return w > 0 || h > 0 ? FORM_BOX : FORM_NONE;
	}

	/** Every row as the scene packs it: an edit's geometry over the table's. */
	private readonly rows: ShapeRows = {
		// Kept equal to the table's rows by `sync`.
		numRows: 0,
		form: (i) => this.formOf(i),
		box: (i, out) => {
			const override = this.dirtyOverrides.get(i);
			out.rotation = this.columns?.rotation[i] ?? 0;
			if (override) {
				out.x = override.x;
				out.y = override.y;
				out.w = override.w;
				out.h = override.h;
			} else {
				out.x = this.xArr[i]!;
				out.y = this.yArr[i]!;
				out.w = this.wArr[i]!;
				out.h = this.hArr[i]!;
			}
		},
		path: (i, out) => {
			const override = this.dirtyOverrides.get(i);
			if (override) {
				out.values = override.polygon;
				out.start = 0;
				out.end = override.polygon.length;
				return;
			}
			const polygon = this.columns?.polygon;
			out.values = polygon?.values ?? [];
			out.start = polygon?.offsets[i] ?? 0;
			out.end = polygon?.offsets[i + 1] ?? 0;
		},
	};

	/** The item's opening, at the frame that draws its shapes first: the picture, every outline and the fills. */
	private markOpening(): void {
		const opening = this.opening;
		const meter = this.meter;
		if (!opening || !meter || !opening.has('columns read') || opening.has('first frame submitted'))
			return;
		meter.atSubmit((at) => opening.mark('first frame submitted', at));
		this.drawnOpening = opening;
		this.markFilled();
	}

	/** The item's opening, at the first frame that draws its base's fills: with its first frame, or the frame after the
	 *  fills are cut (`askAfterFirst`). */
	private markFilled(): void {
		const opening = this.opening;
		const meter = this.meter;
		if (!opening || !meter || this.drawnOpening !== opening || this.filledOpening === opening)
			return;
		if (this.scene.fillsDue) return;
		meter.atSubmit((at) => opening.mark('fills ready', at));
		this.filledOpening = opening;
		this.markSettling();
	}

	/** The item's opening, once its shapes' first frame is drawn and the mask pass has run over its table (whichever
	 *  comes last), or at a frame after both: once no mask within reach is being painted or waits for its upload, the
	 *  masks are ready when the frame being made or the next is submitted, and the canvas settled when the GPU finished
	 *  it. */
	private markSettling(): void {
		const opening = this.opening;
		const meter = this.meter;
		if (!opening || !meter || opening.has('masks ready')) return;
		// Never before the shapes' fills are drawn: with them or after.
		if (this.filledOpening !== opening || this.maskedOpening !== opening) return;
		if (this.masks.busy) return;
		meter.atSubmit((at) => opening.mark('masks ready', at));
		meter.atDone((at) => opening.mark('settled', at));
	}

	/** What the shapes are, for the performance readout: by kind, and the vertices of the polygons' outlines. */
	private countDrawn(meter: FrameMeter): void {
		let boxes = 0;
		let polygons = 0;
		let vertices = 0;
		let other = 0;
		for (let i = 0; i < this.numRows; i++) {
			if (this.hiddenMask[i]) continue;
			const form = this.formOf(i);
			if (form === FORM_BOX) boxes += 1;
			else if (form === FORM_POLYGON) {
				polygons += 1;
				const override = this.dirtyOverrides.get(i);
				vertices += (override ? override.polygon.length : this.polygonLength(i)) / 2;
			} else if (form !== FORM_NONE) other += 1;
		}
		const name = this.meterName;
		meter.count(`${name}: boxes`, boxes);
		meter.count(`${name}: polygons`, polygons);
		meter.count(`${name}: polygon vertices`, vertices);
		meter.count(`${name}: points and lines`, other);
	}

	/** Typed edges between annotations — the canvas half of a relation. Indices, not ids, for the reason on the field
	 *  above. Drawn by the next frame. */
	setLinks(links: LinkEdge[]): void {
		this.links = links;
		this.linkEnds = new Set(links.flatMap(({ from, to }) => [from, to]));
		this.draggedLinks = this.linksOf(this.dragged);
		this.linksStale = true;
		this.stage.requestDraw();
	}

	/** What a press finds of row `i`, and whose handles it takes: what is drawn of it, and of a mask its box. */
	kindAt(i: number): PickKind {
		return PICKED[this.formOf(i)] ?? 'box';
	}

	/** Whether a row is left undrawn: a hidden layer or track, a local delete, a shape pinned to another frame, or a
	 *  track's keyframe that does not stand for its track at the playhead or whose track is absent there. Such a row is
	 *  not clickable, and has no handles. */
	isHidden(index: number): boolean {
		if (this.hiddenMask[index] === 1) return true;
		return this.trackOf.has(index) && !this.shownBoxes().has(index);
	}

	/** Whether row `i` has a place on the picture now: a mask, a track's keyframe standing for its box at the playhead,
	 *  or a shape with an outline, a line or a point. A time region or a whole-item tag has none, so it takes no handles
	 *  there. */
	hasPlace(i: number): boolean {
		if (i < 0 || i >= this.numRows) return false;
		if (this.trackOf.has(i)) return this.shownBoxes().has(i);
		return this.kinds[i] === KIND_MASK || this.formOf(i) !== FORM_NONE;
	}

	/** A row's geometry as it is drawn now: a track's keyframe standing for it as its box at the playhead (a box, so no
	 *  polygon: the row's own belongs to its keyframe's moment), else an edit's over the table's. */
	getGeometry(index: number): {
		x: number;
		y: number;
		w: number;
		h: number;
		polygon: number[] | null;
	} {
		const box = this.trackOf.has(index) ? this.shownBoxes().get(index) : undefined;
		if (box) return { x: box.x, y: box.y, w: box.width, h: box.height, polygon: null };
		const override = this.dirtyOverrides.get(index);
		if (override) {
			return {
				x: override.x,
				y: override.y,
				w: override.w,
				h: override.h,
				polygon: override.polygon,
			};
		}
		return {
			x: this.xArr[index]!,
			y: this.yArr[index]!,
			w: this.wArr[index]!,
			h: this.hArr[index]!,
			polygon: this.getPolygonSlice(index),
		};
	}

	/** Row `index`'s box as its corners, where it is drawn: turned as the box is. */
	cornersOf(index: number): number[] {
		return boxCorners(this.getGeometry(index), this.columns?.rotation[index] ?? 0);
	}

	/** The row under the pointer, or none: its 8 bytes of style and those of the row hovered before. */
	hover(index: number | null): void {
		if (index === this.hovered) return;
		if (this.hovered !== null) this.restyle.add(this.hovered);
		if (index !== null) this.restyle.add(index);
		this.hovered = index;
		this.stage.requestDraw();
	}

	/** The row whose shape an editor drags now, or none: drawn dimmed and not as the selection where it was, while the
	 *  editor draws it under the pointer (`#lib/gpu/draw/draft.ts`); its 8 bytes of style and those of the row before. */
	setDragged(index: number | null): void {
		if (index === this.dragged) return;
		if (this.dragged !== null) {
			this.restyle.add(this.dragged);
			// Its links and its chip go back to the row's own place: where the release wrote it, or where it was on a cancel.
			if (this.draggedAt !== null && this.linkEnds.has(this.dragged)) this.linksStale = true;
		}
		const moved = this.dragged !== null && this.draggedAt !== null ? this.dragged : null;
		if (index !== null) this.restyle.add(index);
		this.dragged = index;
		this.draggedAt = null;
		// The chip goes back over the row's own place, and any chip now over the selection's handles is taken away at once
		// (a group's, placed while a member was dragged); the chips are chosen again when the app is idle.
		if (moved !== null) {
			this.placeChipOf(moved);
			this.dropChipsOverSelection();
			this.askChips();
		}
		this.draggedLinks = this.linksOf(index);
		this.stage.requestDraw();
	}

	/** Whether the dragged row carries something drawn at its place under the pointer (`dragTo`): a link at either end
	 *  of it, or the chip it is under. */
	dragCarries(): boolean {
		return (
			this.dragged !== null && (this.draggedLinks.length > 0 || this.chipped.has(this.dragged))
		);
	}

	/** Where the editor has the dragged row now (`setDragged`): its links are drawn to it there in the frame the editor's
	 *  draft is, as the design has a dragged endpoint carry its links (`docs/design/renderer.md` §2.4), only their
	 *  records packed again, and its chip is placed over it there. */
	dragTo(at: { x: number; y: number; w: number; h: number }): void {
		if (this.dragged === null || !this.dragCarries()) return;
		this.draggedAt = { x: at.x, y: at.y, w: at.w, h: at.h };
		if (this.draggedLinks.length > 0) {
			this.linksMoved = true;
			this.stage.requestDraw();
		}
		this.placeChipOf(this.dragged);
	}

	/** Row `i`'s box where a chip and the handles' reach are placed from: the dragged row's where the editor has it now
	 *  (`dragTo`), any other's own. */
	private chipBoxOf(i: number, out: MaskBox): void {
		if (i === this.dragged && this.draggedAt !== null) {
			out.x = this.draggedAt.x;
			out.y = this.draggedAt.y;
			out.w = this.draggedAt.w;
			out.h = this.draggedAt.h;
		} else this.boxOf(i, out);
	}

	/** Place the chip `row` is under over its members' boxes as they are now (`chipBoxOf`), and tell the page; the other
	 *  chips are left as they were until they are chosen again. */
	private placeChipOf(row: number): void {
		const held = this.chipped.get(row);
		const view = this.view;
		if (held === undefined || view === null || this.chips === null) return;
		const k = this.shownChips.findIndex((chip) => chip.row === held.row);
		if (k < 0) return;
		const box = this.chipBox;
		let minX = Infinity;
		let minY = Infinity;
		for (const i of held.members) {
			this.chipBoxOf(i, box);
			minX = Math.min(minX, box.x);
			minY = Math.min(minY, box.y);
		}
		const { x, y } = chipPlace(minX, minY, view, this.stageView.zoom || 1);
		const chip = this.shownChips[k]!;
		if (chip.x === x && chip.y === y) return;
		const next = this.shownChips.slice();
		next[k] = { ...chip, x, y };
		this.shownChips = next;
		this.chips.tell(next);
	}

	/** Take away at once every chip over the selected shapes or the reach of their handles, telling the page. */
	private dropChipsOverSelection(): void {
		const chips = this.chips;
		if (chips === null) return;
		const scale = this.stageView.zoom || 1;
		const reach = this.selectionReach(scale);
		const kept = this.shownChips.filter(
			(chip) =>
				!reach.some((r) =>
					intersects(this.chipRect(chip.x, chip.y, chips.width(chip.text), scale), r),
				),
		);
		if (kept.length === this.shownChips.length) return;
		this.shownChips = kept;
		chips.tell(kept);
	}

	/** The links with `row` at an end, by their place in `links`. */
	private linksOf(row: number | null): number[] {
		if (row === null || !this.linkEnds.has(row)) return [];
		const found: number[] = [];
		this.links.forEach(({ from, to }, k) => {
			if (from === row || to === row) found.push(k);
		});
		return found;
	}

	/** Where a link's end is drawn now: the dragged row where the editor has it, any other where it is drawn, or null
	 *  where it is not drawn. */
	private readonly linkEnd = (i: number): { x: number; y: number; w: number; h: number } | null => {
		if (i >= this.numRows) return null;
		if (i === this.dragged && this.draggedAt !== null) return this.draggedAt;
		return this.isHidden(i) ? null : this.getGeometry(i);
	};

	/** The one row selected, or none (`highlightSet`). */
	highlight(index: number | null): void {
		this.highlightSet(index === null ? new Set() : new Set([index]));
	}

	/** Number of rows in the current table */
	getNumRows(): number {
		return this.numRows;
	}

	/** Whether a row is hidden by the current layer filter */
	isVisible(index: number): boolean {
		return !this.hiddenMask[index];
	}

	/** The rows selected: the 8 bytes of style of each row that joins or leaves the selection, and nothing else; one the
	 *  person left out is drawn as it joins and left out again as it leaves (`hiddenOf`). */
	highlightSet(indices: ReadonlySet<number>): void {
		const changed = [...new Set([...this.selected, ...indices])].filter(
			(i) => this.selected.has(i) !== indices.has(i),
		);
		if (changed.length === 0) return;
		const leftOut = this.leftOut();
		for (const i of changed) {
			this.restyle.add(i);
			if (i < this.numRows && leftOut(i)) this.touched.add(i);
		}
		this.selected = new Set(indices);
		if (this.touched.size > 0) {
			this.dirty = true;
			this.sync();
		}
		// No chip covers the selected shapes or their handles: those over them now are taken away at once, so a press on
		// a handle is never a chip's, and the chips are chosen again around them when the app is idle.
		this.dropChipsOverSelection();
		this.askChips();
		this.stage.requestDraw();
	}

	/** Smallest visible annotation at point (used for hover + normal click) */
	getAnnotationAtPoint(x: number, y: number): number | null {
		const hits = this.getAllAnnotationsAtPoint(x, y);
		return hits.length > 0 ? hits[0]! : null;
	}

	/**
	 * Every shape a pick at a point finds, in the order Alt+click cycles through them: those whose drawing holds it,
	 * smallest first, then those whose drawing is within `PICK_TOLERANCE_PX` CSS pixels of it, nearest first
	 * (`shape-index.ts`). Hidden, deleted and track-hidden rows are never found.
	 */
	getAllAnnotationsAtPoint(x: number, y: number): number[] {
		if (!this.table || this.columns === null) return [];
		const began = this.meter ? performance.now() : 0;
		// The stage's scale is CSS pixels to an image unit: the renderer takes the device pixel ratio as its resolution
		// (`ImageStage.svelte`), so the tolerance is in CSS pixels at any ratio.
		const scale = this.stageView.zoom || 1;
		this.pickScale = scale;
		this.pickSource.reach = (this.style.strokeWidth / 2 + POINT_MARKER_PX) / scale;
		const hits = pickAt(x, y, PICK_TOLERANCE_PX / scale, this.pickSource);
		const meter = this.meter;
		if (meter) {
			this.picks += 1;
			this.pickMs += performance.now() - began;
			meter.count(`${this.meterName}: picks`, this.picks);
			meter.count(`${this.meterName}: picks ms`, Math.round(this.pickMs * 1000) / 1000);
		}
		return hits;
	}

	/** For the performance readout: the picks asked since the layer was made, and the time they took in all. */
	private picks = 0;
	private pickMs = 0;
	/** The stage's scale at the pick being asked, for a keypoint's marker in image units. */
	private pickScale = 1;

	/** What a pick asks of this layer: the index's rows near the point, every row an edit moved, and the keyframe rows
	 *  standing for the tracks whose box at the playhead is near it; and each row's shape as it is drawn now (a track's
	 *  box at the playhead, else an edit's over the table's). Its `reach` is set at each pick, from the stage's scale
	 *  then. */
	private readonly pickSource: Omit<PickSource, 'reach'> & { reach: number } = {
		reach: 0,
		near: (minX, minY, maxX, maxY) => {
			const rows = this.shapeIndex?.search(minX, minY, maxX, maxY) ?? [];
			// The rows appended since the index was built are each tested exactly.
			for (let i = this.indexedRows; i < this.numRows; i++) rows.push(i);
			const dirty = this.dirtyOverrides;
			const tracked = this.trackOf;
			if (dirty.size === 0 && tracked.size === 0) return rows;
			// A row an overlay moved is asked where it is now, whatever box the index holds for it; a keyframe only as the
			// box of the track it stands for at the playhead.
			const moved = rows.filter((i) => !dirty.has(i) && !tracked.has(i));
			for (const i of dirty.keys()) if (!tracked.has(i)) moved.push(i);
			for (const [i, box] of this.shownBoxes())
				if (
					box.x <= maxX &&
					box.x + box.width >= minX &&
					box.y <= maxY &&
					box.y + box.height >= minY
				)
					moved.push(i);
			return moved;
		},
		shape: (i, out) => this.pickShape(i, out),
	};

	private pickShape(i: number, out: PickShape): boolean {
		const columns = this.columns;
		if (columns === null || i < 0 || i >= this.numRows || this.hiddenMask[i]) return false;
		// A keyframe is picked as its track's box at the playhead: its own polygon lives at another moment.
		const trk = this.trackOf.has(i) ? this.shownBoxes().get(i) : undefined;
		if (this.trackOf.has(i) && !trk) return false;
		const override = trk ? undefined : this.dirtyOverrides.get(i);
		if (override) {
			out.x = override.x;
			out.y = override.y;
			out.w = override.w;
			out.h = override.h;
			out.points = override.polygon;
			out.start = 0;
			out.end = override.polygon.length;
		} else if (trk) {
			out.x = trk.x;
			out.y = trk.y;
			out.w = trk.width;
			out.h = trk.height;
			out.start = 0;
			out.end = 0;
		} else {
			out.x = this.xArr[i]!;
			out.y = this.yArr[i]!;
			out.w = this.wArr[i]!;
			out.h = this.hArr[i]!;
			out.points = columns.polygon.values;
			out.start = columns.polygon.offsets[i]!;
			out.end = columns.polygon.offsets[i + 1]!;
		}
		out.kind = this.kindAt(i);
		// What is drawn of it reaches half the stroke past its geometry, in screen pixels at every zoom, and a keypoint's
		// marker past its point: a pick is judged against that.
		out.reach = this.style.strokeWidth / 2 / this.pickScale;
		if (out.kind === 'point') out.reach += POINT_MARKER_PX / this.pickScale;
		return true;
	}

	/** Row `i`'s box as it is drawn now, for its mask and its chip: a track's at the playhead, else an edit's over the
	 *  table's. */
	private boxOf(i: number, out: MaskBox): void {
		const box = this.trackOf.has(i) ? this.shownBoxes().get(i) : undefined;
		if (box) {
			out.x = box.x;
			out.y = box.y;
			out.w = box.width;
			out.h = box.height;
			return;
		}
		const override = this.dirtyOverrides.get(i);
		out.x = override ? override.x : this.xArr[i]!;
		out.y = override ? override.y : this.yArr[i]!;
		out.w = override ? override.w : this.wArr[i]!;
		out.h = override ? override.h : this.hArr[i]!;
	}

	destroy(): void {
		this.destroyed = true;
		this.cancelFold?.();
		this.cancelFold = null;
		this.removeLayer();
		this.shapes.close();
		this.masks.close();
		this.cancelChips?.();
		this.cancelChips = null;
	}

	/** Get polygon vertices for row i (pre-cached, no Arrow decode) */
	private getPolygonSlice(i: number): number[] | null {
		const cached = this.polygonCache[i];
		if (cached !== undefined) return cached;
		const polygon = this.columns?.polygon;
		if (polygon === undefined || i >= this.numRows) return null;
		const from = polygon.offsets[i]!;
		const to = polygon.offsets[i + 1]!;
		const made = to > from ? Array.from(polygon.values.subarray(from, to)) : null;
		this.polygonCache[i] = made;
		return made;
	}

	/** How many numbers row `i`'s polygon holds, read off the column's offsets. */
	private polygonLength(i: number): number {
		const polygon = this.columns?.polygon;
		if (polygon === undefined || i >= this.numRows) return 0;
		return polygon.offsets[i + 1]! - polygon.offsets[i]!;
	}
}

/** What a row's style is read from, by code (`AnnotationLayer.styleLookups`), and what it was made from. */
interface StyleLookups {
	key: readonly unknown[];
	classes: CodedLooks;
	layers: CodedLooks;
	/** Each status's colour (`0xRRGGBB`). */
	statusColour: number[];
	predicted: Uint8Array;
	modelMade: Uint8Array;
}

/** What is set of a coded column's names (`ValueLook`), by code: a colour where there is one. */
interface CodedLooks {
	hidden: Uint8Array;
	colour: (number | undefined)[];
	opacity: number[];
}

function looksByCode({ names }: Codes, looks: ReadonlyMap<string, ValueLook>): CodedLooks {
	return {
		hidden: Uint8Array.from(names, (name) => (looks.get(name)?.hidden ? 1 : 0)),
		colour: names.map((name) => looks.get(name)?.colour),
		opacity: names.map((name) => looks.get(name)?.opacity ?? 1),
	};
}

/** A rectangle on screen, in CSS pixels. */
interface ScreenRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/** Whether two rectangles on screen share any area. */
function intersects(a: ScreenRect, b: ScreenRect): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Whether a box and the view share any of the picture. */
function overlaps(box: MaskBox, view: ViewportBounds): boolean {
	return (
		box.x <= view.x + view.width &&
		box.x + box.w >= view.x &&
		box.y <= view.y + view.height &&
		box.y + box.h >= view.y
	);
}
