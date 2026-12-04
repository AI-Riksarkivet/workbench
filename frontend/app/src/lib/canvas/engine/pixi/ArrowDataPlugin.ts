import { Application, Container, Graphics, Sprite, Texture } from 'pixi.js';
import type { FrameMeter } from '#lib/gpu/frame.ts';
import { perfWorkBegan, perfWorked, type OpenSpan } from '#lib/gpu/perf.ts';
import type { Table } from 'apache-arrow';
import type { ViewportBounds } from './types.js';
import { isAxisAlignedRect, pointInPolygon } from '../interaction/geometry.js';
import {
	bandOf,
	maskBytes,
	decodedBytes,
	MASK_BYTES_BUDGET,
	MOVING_FOR_MS,
	planMasks,
	reachOf,
	touches,
	UPLOADS_AT_REST,
	UPLOADS_WHILE_MOVING,
	within,
} from './mask-residency.js';

/** Default color function — consumers can override */
const DEFAULT_COLOR = 0x8b5cf6; // purple

/** Function that maps a status string to a hex color */
export type ColorFn = (status: string) => number;

/** Visual style for annotation rendering */
export interface AnnotationStyle {
	fillAlpha: number;
	strokeWidth: number;
	strokeAlpha: number;
}

/** Layer configuration passed from the UI store */
export interface LayerConfig {
	hiddenGroups: Set<string>;
	groupByColumn: string;
	groupColors: Map<string, number>;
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

/** Interpolate between two hex colors. t=0→a, t=1→b */
function lerpColor(a: number, b: number, t: number): number {
	const ar = (a >> 16) & 0xff,
		ag = (a >> 8) & 0xff,
		ab = a & 0xff;
	const br = (b >> 16) & 0xff,
		bg = (b >> 8) & 0xff,
		bb = b & 0xff;
	const r = Math.round(ar + (br - ar) * t);
	const g = Math.round(ag + (bg - ag) * t);
	const bv = Math.round(ab + (bb - ab) * t);
	return (r << 16) | (g << 8) | bv;
}

/** 3-stop gradient: red → yellow → green */
function heatColor(t: number): number {
	const clamped = Math.max(0, Math.min(1, t));
	if (clamped < 0.5) {
		return lerpColor(0xef4444, 0xeab308, clamped * 2); // red → yellow
	}
	return lerpColor(0xeab308, 0x22c55e, (clamped - 0.5) * 2); // yellow → green
}

/** Categorical palette (10 distinct colors) */
const CATEGORY_PALETTE = [
	0x3b82f6, 0xef4444, 0x22c55e, 0xeab308, 0xa855f7, 0xf97316, 0x06b6d4, 0xec4899, 0x6366f1,
	0x14b8a6,
];

const DEFAULT_STYLE: AnnotationStyle = {
	fillAlpha: 0.08,
	strokeWidth: 1.5,
	strokeAlpha: 0.8,
};

/** One typed edge to draw, by ROW INDEX. */
export interface LinkEdge {
	from: number;
	to: number;
}

//: Deliberately not a token from the design system: this is a WebGPU draw call, not CSS, and the
//: engine is framework-agnostic — it cannot read a Tailwind variable. Amber reads against both the
//: page image and the shape strokes, and is not any status colour, so an edge is never mistaken for
//: a state.
const LINK_COLOR = 0xf59e0b;
const LINK_WIDTH = 2;
const LINK_ALPHA = 0.9;
const ARROW_LEN = 14;
const ARROW_HALF = 6;

/** The screen-space path of one edge: the line, plus the two base corners of its arrowhead.
 *
 *  Separated from the Pixi calls so the MATH is testable without a GPU — an arrowhead pointing the
 *  wrong way is a correctness bug about a DIRECTED relation (which end is the key and which the
 *  value is the one fact a KIE reviewer is checking), and it should not take a WebGPU context to
 *  catch it.
 *
 *  `null` for two centres that coincide: there is no direction to point, and normalising a
 *  zero-length vector yields NaN, which Pixi draws as nothing while reporting nothing.
 */
export function linkPath(
	ax: number,
	ay: number,
	bx: number,
	by: number,
): {
	ax: number;
	ay: number;
	bx: number;
	by: number;
	leftX: number;
	leftY: number;
	rightX: number;
	rightY: number;
} | null {
	const dx = bx - ax;
	const dy = by - ay;
	const len = Math.hypot(dx, dy);
	if (len < 1) return null;
	const ux = dx / len;
	const uy = dy / len;
	// The perpendicular, for the arrowhead's width.
	const px = -uy;
	const py = ux;
	return {
		ax,
		ay,
		bx,
		by,
		leftX: bx - ux * ARROW_LEN + px * ARROW_HALF,
		leftY: by - uy * ARROW_LEN + py * ARROW_HALF,
		rightX: bx - ux * ARROW_LEN - px * ARROW_HALF,
		rightY: by - uy * ARROW_LEN - py * ARROW_HALF,
	};
}

export class ArrowDataPlugin {
	private app: Application;
	/** The performance readout's meter (`#lib/gpu/frame.ts`), told what each sync drew under `meterName`; null while
	 *  the readout is off, which adds nothing. */
	meter: FrameMeter | null = null;
	meterName = 'shapes';
	/** The opening of the item this layer draws, marked as the layer gets on (`#lib/gpu/perf.ts`); null while the
	 *  readout is off, and on a layer that is not the item's own. */
	opening: OpenSpan | null = null;
	/** Masks whose pictures are being decoded, counted only while the readout is on (an opening waits for none). */
	private decoding = 0;
	private container: Container;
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

	// Pixi-native: one Container per group → toggle .visible for instant show/hide
	private groupContainers = new Map<string, Container>();

	// Raster mask overlay layer (rendered below vector annotations)
	private maskContainer: Container;
	/** The masks decoded or being decoded, by row, least recently within reach of the view first
	 *  (`mask-residency.ts`): the order the plan releases them in. */
	private maskSprites = new Map<number, Sprite>();
	/** The bitmap each decoded mask's texture holds, closed when its sprite is released. */
	private maskBitmaps = new Map<Sprite, ImageBitmap>();
	/** What each decoded mask holds (`decodedBytes`), and their total. */
	private maskBytes = new Map<number, number>();
	private keptBytes = 0;
	/** The rows within the keep band at the last mask pass: none of them is released for the budget. */
	private lastBand: number[] = [];
	/** When the view last moved (`performance.now()`), for the uploads a frame takes. */
	private movedAt = Number.NEGATIVE_INFINITY;
	/** Decoded masks waiting for their texture, given a few a frame (`takeArrived`). */
	private maskArrived: { i: number; sprite: Sprite; bitmap: ImageBitmap }[] = [];
	/** For the performance readout, since the table was loaded: masks decoded, and those decoded again after a release. */
	private masksDecoded = 0;
	private masksReDecoded = 0;
	private everDecoded = new Set<number>();
	/** For the performance readout: the full syncs a view leaving the shapes' region caused. */
	private viewSyncs = 0;

	// Highlight layers (always on top)
	private highlightGraphics: Graphics;
	private linkGraphics: Graphics;
	/** Typed edges to draw, as ROW INDICES. The caller owns the id→index mapping: this plugin knows
	 *  rows by position and has never known what an annotation is called. */
	private links: LinkEdge[] = [];
	private hoverGraphics: Graphics;

	// ── Arrow column cache ──
	// Only re-materialized when the Table reference changes (tracked via cachedTable).
	// Float32 columns are zero-copy views into the Arrow buffer — no allocation.
	// String columns (status, group-by) are materialized once as string[].
	private cachedTable: Table | null = null;
	private table: Table | null = null;
	private numRows = 0;
	private xArr: Float32Array = new Float32Array(0);
	private yArr: Float32Array = new Float32Array(0);
	private wArr: Float32Array = new Float32Array(0);
	private hArr: Float32Array = new Float32Array(0);
	private polygonCache: (number[] | null)[] = []; // materialized once per table load
	private statusStr: string[] = []; // materialized once per table load
	private shapeTypeStr: string[] = []; // materialized once per table load
	private maskStr: string[] = []; // base64 mask data URLs, materialized once per load

	// ── Group-by column cache ──
	// Re-materialized when table OR groupByColumn changes.
	private cachedGroupByCol = '';
	private groupByStr: string[] = []; // materialized once per column switch

	// ── Hidden mask ──
	// Reused allocation — only grows, never shrinks (avoids GC churn).
	private hiddenMask: Uint8Array = new Uint8Array(0);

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

	// ── Track display overlay ──
	// Where each tracked object IS at the current playhead: interpolated geometry for the row that
	// REPRESENTS its track right now, and the row indices hidden because another row does. Display
	// state, NEVER an edit — it lives beside `dirtyOverrides` precisely so it can never leak into
	// `getDirtyOverrides()` and ride a save payload (interpolated boxes are computed, not authored,
	// and persisting one would invent geometry nobody drew). Dirty wins over track everywhere: a
	// live drag edit is an authored value and must beat the interpolation under it.
	private trackOverrides = new Map<number, { x: number; y: number; w: number; h: number }>();
	private trackHidden: Set<number> = new Set();

	// Locally-deleted rows, by row INDEX — the same shape as every other overlay here.
	//
	// The Arrow table is immutable and only replaced on reload, so a delete cannot be expressed by
	// mutating it. Without this overlay the deleted shape stayed on the canvas until Save triggered a
	// reload, while the sidebar dropped it immediately — one delete, two answers. The controller's
	// only canvas-directed call was `interaction.handleKeyDown('Delete')`, which is a guaranteed
	// no-op: `activeTool` is null in select mode (the only mode a selection-delete happens in) and no
	// tool implements 'Delete' anyway, so it looked like the canvas half and did nothing.
	private deletedRows: Set<number> = new Set();

	// Layer filtering
	private hiddenGroups: Set<string> = new Set();
	private groupByColumn: string = 'label';
	private groupColors: Map<string, number> = new Map();

	// Viewport culling
	private viewportBounds: ViewportBounds | null = null;
	/** The region the last sync culled the shapes to (the view and one view beyond each edge, `bandOf`); null,
	 *  everything. A view that leaves it is synced again in the next frame: a pan of up to a whole view rebuilds
	 *  nothing. */
	private shapeReach: ViewportBounds | null = null;

	// ── Heatmap ──
	private heatmapColumn: string | null = null;
	private heatmapColors: number[] = []; // pre-computed per-row color

	constructor(app: Application, colorFn?: ColorFn, style?: Partial<AnnotationStyle>) {
		this.app = app;
		this.colorFn = colorFn ?? (() => DEFAULT_COLOR);
		this.style = { ...DEFAULT_STYLE, ...style };
		this.container = new Container();
		this.container.label = 'annotations';
		this.container.cullable = true;
		app.stage.addChild(this.container);
		// Decoded masks get their textures right before a render, whoever asked for it: a pan's own render uploads them,
		// and no render of the stage is added for them while one is coming anyway.
		app.renderer.runners.prerender.add(this.uploadHook);

		// Mask overlay layer — added first so it renders BELOW vector annotations
		this.maskContainer = new Container();
		this.maskContainer.label = 'masks';
		this.container.addChild(this.maskContainer);

		// Links sit UNDER hover and highlight: an edge is context for the shapes, and it must never
		// obscure the selection feedback the annotator is steering by. Same container as the shapes,
		// so it inherits the viewport transform for free — an edge drawn in screen space would
		// detach from its endpoints the moment anyone panned.
		this.linkGraphics = new Graphics();
		this.linkGraphics.label = 'links';
		this.container.addChild(this.linkGraphics);

		this.hoverGraphics = new Graphics();
		this.hoverGraphics.label = 'hover';
		this.container.addChild(this.hoverGraphics);

		this.highlightGraphics = new Graphics();
		this.highlightGraphics.label = 'highlight';
		this.container.addChild(this.highlightGraphics);
	}

	load(table: Table): void {
		this.table = table;
		this.dirty = true;
	}

	/** Update visual style and re-render */
	setStyle(style: Partial<AnnotationStyle>): void {
		this.style = { ...this.style, ...style };
		this.dirty = true;
	}

	/** Set a dirty override for a specific row (local edit, no table rebuild) */
	setOverride(
		index: number,
		geo: { x: number; y: number; w: number; h: number; polygon: number[] },
	): void {
		this.dirtyOverrides.set(index, geo);
		this.dirty = true;
	}

	/** Get all dirty overrides (for applying to Arrow table on save) */
	getDirtyOverrides(): ReadonlyMap<
		number,
		{ x: number; y: number; w: number; h: number; polygon: number[] }
	> {
		return this.dirtyOverrides;
	}

	/** Clear all dirty overrides (after save) */
	clearOverrides(): void {
		this.dirtyOverrides.clear();
	}

	/** Adjust override indices after a row is deleted (shifts higher indices down) */
	adjustOverridesForDelete(deletedIndex: number): void {
		const updated = new Map<
			number,
			{ x: number; y: number; w: number; h: number; polygon: number[] }
		>();
		for (const [idx, geo] of this.dirtyOverrides) {
			if (idx < deletedIndex) updated.set(idx, geo);
			else if (idx > deletedIndex) updated.set(idx - 1, geo);
		}
		this.dirtyOverrides = updated;
	}

	/** Check if there are unsaved geometry edits */
	hasDirtyOverrides(): boolean {
		return this.dirtyOverrides.size > 0;
	}

	/** Replace the track display overlay wholesale (the playhead moved — every track re-evaluates).
	 *  `overrides` positions the row representing each live track; `hidden` removes the keyframe
	 *  rows that row stands in for. Indices are row indices into the CURRENT table; the caller
	 *  re-syncs after any reload, exactly as it does for the other index-keyed overlays.
	 *
	 *  An overlay equal to the one held changes nothing and asks for no rebuild: the playhead moves on
	 *  every frame a video presents, and between a track's keyframes held still, or with no track at
	 *  all, every one of those frames would rebuild every shape as it already is. */
	setTrackDisplay(
		overrides: ReadonlyMap<number, { x: number; y: number; w: number; h: number }>,
		hidden: ReadonlySet<number>,
	): void {
		const held = this.trackOverrides;
		let same = overrides.size === held.size && hidden.size === this.trackHidden.size;
		if (same) {
			for (const index of hidden) {
				if (!this.trackHidden.has(index)) {
					same = false;
					break;
				}
			}
		}
		if (same) {
			for (const [index, box] of overrides) {
				const was = held.get(index);
				if (!was || was.x !== box.x || was.y !== box.y || was.w !== box.w || was.h !== box.h) {
					same = false;
					break;
				}
			}
		}
		if (same) return;
		this.trackOverrides = new Map(overrides);
		this.trackHidden = new Set(hidden);
		this.dirty = true;
	}

	/** Hide a row locally, because it is queued for deletion.
	 *
	 *  Index-keyed like {@link setOverride}: the caller already holds the row index it selected, and
	 *  keying by index means the overlay rides the same `hiddenMask` the layer filter uses, so
	 *  hit-testing and mask sprites follow for free. */
	setDeleted(index: number): void {
		this.deletedRows.add(index);
		this.dirty = true;
	}

	/** Drop the local delete overlay — the reloaded table is authoritative.
	 *
	 *  Must be called whenever the table is replaced, or a stale INDEX would hide an unrelated row:
	 *  the overlay is positional, and a reload renumbers everything. */
	clearDeleted(): void {
		if (this.deletedRows.size === 0) return;
		this.deletedRows.clear();
		this.dirty = true;
	}

	/** Un-hide ONE locally-deleted row — the undo of {@link setDeleted}.
	 *
	 *  Separate from {@link clearDeleted}, which drops the whole overlay because the table beneath it
	 *  was replaced. Undoing one delete must not resurrect the others. */
	unsetDeleted(index: number): void {
		if (!this.deletedRows.delete(index)) return;
		this.dirty = true;
	}

	/** Is this row locally deleted? Lets a caller avoid re-selecting a shape that is already gone. */
	isDeleted(index: number): boolean {
		return this.deletedRows.has(index);
	}

	/** The view moved: in the next frame, the masks within reach of it are decoded and those past the bound released,
	 *  and the shapes are culled again when the view left the region they were culled to. */
	setViewport(bounds: ViewportBounds): void {
		this.viewportBounds = bounds;
		this.movedAt = performance.now();
		if (!this.table) return;
		this.viewMoved = true;
		this.requestFrame();
	}

	/**
	 * Patch a cached string value for a specific row.
	 * Used for field edits (label, status, group) that affect rendering
	 * WITHOUT triggering a full Phase 1 re-cache from the Arrow table.
	 */
	setFieldOverride(index: number, field: string, value: string): void {
		if (field === 'status' && index < this.statusStr.length) {
			this.statusStr[index] = value;
			this.dirty = true;
		}
		if (field === this.groupByColumn && index < this.groupByStr.length) {
			this.groupByStr[index] = value;
			this.dirty = true;
		}
	}

	/** Set heatmap column — null to disable */
	setHeatmap(column: string | null): void {
		this.heatmapColumn = column;
		this.heatmapColors = [];
		this.dirty = true;
	}

	/** Get column info for heatmap UI (name + whether numeric) */
	getColumnInfo(): { name: string; numeric: boolean }[] {
		if (!this.table) return [];
		const numericTypes = new Set([
			'Float32',
			'Float64',
			'Int32',
			'Int16',
			'Int8',
			'Uint32',
			'Uint16',
			'Uint8',
		]);
		return this.table.schema.fields.map((f) => ({
			name: f.name,
			numeric:
				numericTypes.has(f.type.toString()) ||
				f.type.typeId === 3 /* Float */ ||
				f.type.typeId === 2 /* Int */,
		}));
	}

	/** Update all layer filtering state — triggers full rebuild on next sync */
	setLayerConfig(config: LayerConfig): void {
		this.hiddenGroups = config.hiddenGroups;
		this.groupByColumn = config.groupByColumn;
		this.groupColors = config.groupColors;
		this.dirty = true;
	}

	/**
	 * Fast path: toggle a single group's visibility via Pixi Container.visible.
	 * No full sync, no allocation — just flips the flag and re-renders.
	 */
	setGroupVisible(group: string, visible: boolean): boolean {
		const c = this.groupContainers.get(group);
		if (!c) return false;
		c.visible = visible;
		// Update hiddenMask using pre-cached string[] — no String() allocation
		for (let i = 0; i < this.numRows; i++) {
			if (this.groupByStr[i] === group) {
				this.hiddenMask[i] = visible ? 0 : 1;
			}
		}
		this.app.render();
		return true;
	}

	/** Build the shapes again when what is drawn changed; `forView` when a moved view asked for it. */
	sync(forView = false): void {
		if (!this.table || !this.dirty) return;
		// The frame this rebuild leads to is timed from here (`#lib/gpu/frame.ts`): the rebuild is its cost.
		this.meter?.begin();
		this.meter?.rebuilt(forView);
		this.stale = false;

		const table = this.table;
		this.numRows = table.numRows;
		const numRows = this.numRows;

		// ── Phase 1: Cache Arrow columns ──
		// Only re-materialize when the Table reference changes.
		// Float32 columns → zero-copy views (no allocation)
		// String columns → materialized once into reusable string[]
		if (table !== this.cachedTable) {
			this.cachedTable = table;
			this.xArr = table.getChild('x')!.toArray() as Float32Array;
			this.yArr = table.getChild('y')!.toArray() as Float32Array;
			this.wArr = table.getChild('width')!.toArray() as Float32Array;
			this.hArr = table.getChild('height')!.toArray() as Float32Array;

			// Materialize polygons once — avoids per-access Arrow Vector decode
			const polyCol = table.getChild('polygon');
			this.polygonCache = new Array(numRows);
			for (let i = 0; i < numRows; i++) {
				if (polyCol) {
					const val = polyCol.get(i);
					if (val && val.length > 0) {
						const arr = new Array(val.length);
						for (let j = 0; j < val.length; j++) arr[j] = val.get(j);
						this.polygonCache[i] = arr;
					} else {
						this.polygonCache[i] = null;
					}
				} else {
					this.polygonCache[i] = null;
				}
			}

			// Use vector.memoize() for string columns — caches decoded strings
			// after first access instead of eagerly materializing all N strings
			const statusCol = table.getChild('status')?.memoize();
			this.statusStr = new Array(numRows);
			for (let i = 0; i < numRows; i++) {
				this.statusStr[i] = String(statusCol?.get(i) ?? 'prediction');
			}

			// shape_type + mask columns (absent in older tables → "")
			const shapeCol = table.getChild('shape_type')?.memoize();
			const maskCol = table.getChild('mask')?.memoize();
			this.shapeTypeStr = new Array(numRows);
			this.maskStr = new Array(numRows);
			for (let i = 0; i < numRows; i++) {
				this.shapeTypeStr[i] = engineShape(shapeCol ? String(shapeCol.get(i) ?? '') : '');
				this.maskStr[i] = maskCol ? String(maskCol.get(i) ?? '') : '';
			}
			this.opening?.mark('columns read');

			// Table changed — release every mask; syncMasks() decodes those within reach again.
			this.releaseMasks();
			this.masksDecoded = 0;
			this.masksReDecoded = 0;
			this.everDecoded.clear();

			this.cachedGroupByCol = '';
		}

		// ── Phase 2: Cache group-by column ──
		if (this.groupByColumn !== this.cachedGroupByCol) {
			this.cachedGroupByCol = this.groupByColumn;
			const col = table.getChild(this.groupByColumn)?.memoize();
			this.groupByStr = new Array(numRows);
			for (let i = 0; i < numRows; i++) {
				this.groupByStr[i] = String(col?.get(i) ?? '');
			}
		}

		// ── Phase 3: Compute hidden mask ──
		// Reuse allocation — only grow, never shrink
		if (this.hiddenMask.length < numRows) {
			this.hiddenMask = new Uint8Array(numRows);
		} else {
			this.hiddenMask.fill(0, 0, numRows);
		}
		if (this.hiddenGroups.size > 0) {
			for (let i = 0; i < numRows; i++) {
				if (this.hiddenGroups.has(this.groupByStr[i]!)) {
					this.hiddenMask[i] = 1;
				}
			}
		}
		// Deleted rows ride the SAME mask as a hidden layer, which is what makes this cheap and
		// complete: the draw loop, hit-testing and mask-sprite visibility all consult `hiddenMask`, so
		// a deleted shape stops being drawn AND clickable. (The draw loop did not, until a pixel-level
		// test proved the shape was still on screen — it hid whole GROUPS at the container and had no
		// per-row gate at all.)
		for (const i of this.deletedRows) {
			if (i < numRows) this.hiddenMask[i] = 1;
		}
		// Track-hidden rows ride the same mask, for the same reason deleted rows do: draw,
		// hit-testing and mask sprites all consult it, so a keyframe whose track is represented by
		// another row (or is outside its lifetime) stops being drawn AND clickable in one place.
		for (const i of this.trackHidden) {
			if (i < numRows) this.hiddenMask[i] = 1;
		}

		// ── Phase 3.5: Compute heatmap colors ──
		if (this.heatmapColumn && this.heatmapColors.length !== numRows) {
			const col = table.getChild(this.heatmapColumn);
			this.heatmapColors = new Array(numRows);
			if (col) {
				// Detect if numeric by checking first non-null value
				let isNumeric = false;
				for (let i = 0; i < numRows; i++) {
					const v = col.get(i);
					if (v != null) {
						isNumeric = typeof v === 'number';
						break;
					}
				}

				if (isNumeric) {
					// Numeric: find min/max, map to gradient
					let min = Infinity,
						max = -Infinity;
					for (let i = 0; i < numRows; i++) {
						const v = col.get(i) as number;
						if (v != null) {
							if (v < min) min = v;
							if (v > max) max = v;
						}
					}
					const range = max - min || 1;
					for (let i = 0; i < numRows; i++) {
						const v = col.get(i) as number;
						this.heatmapColors[i] = v != null ? heatColor((v - min) / range) : DEFAULT_COLOR;
					}
				} else {
					// Categorical: assign palette colors
					const categories = new Map<string, number>();
					for (let i = 0; i < numRows; i++) {
						const v = String(col.get(i) ?? '');
						if (!categories.has(v)) {
							categories.set(v, CATEGORY_PALETTE[categories.size % CATEGORY_PALETTE.length]!);
						}
						this.heatmapColors[i] = categories.get(v)!;
					}
				}
			} else {
				this.heatmapColors.fill(DEFAULT_COLOR);
			}
		}

		// ── Phase 4: Build per-group, per-color row indices ──
		const useHeatmap = this.heatmapColumn !== null && this.heatmapColors.length === numRows;
		// Culled to the view and one view beyond each edge, so a pan within that finds the shapes drawn; a view that
		// leaves the region is synced again (`setViewport`).
		const vp = bandOf(this.viewportBounds);
		this.shapeReach = vp;
		const grouped = new Map<string, Map<number, number[]>>();

		for (let i = 0; i < numRows; i++) {
			// Row-level visibility. Group hiding happens at the CONTAINER (`gc.visible` below), which
			// is cheap and right for a layer toggle — but it cannot express "this ONE row is gone",
			// which is what a local delete is. Without this skip a deleted shape stayed drawn while
			// hit-testing and mask sprites already treated it as hidden: three consumers of the same
			// mask, one of which never read it.
			if (this.hiddenMask[i]) continue;

			// Viewport culling
			if (vp) {
				const ovr = this.dirtyOverrides.get(i) ?? this.trackOverrides.get(i);
				const ax = ovr ? ovr.x : this.xArr[i];
				const ay = ovr ? ovr.y : this.yArr[i];
				const aw = ovr ? ovr.w : this.wArr[i];
				const ah = ovr ? ovr.h : this.hArr[i];
				if (
					ax! + aw! < vp.x ||
					ax! > vp.x + vp.width ||
					ay! + ah! < vp.y ||
					ay! > vp.y + vp.height
				) {
					continue;
				}
			}

			// All lookups are pre-cached string[] — zero allocation in this loop
			const groupVal = this.groupByStr[i];
			const color = useHeatmap
				? this.heatmapColors[i]
				: (this.groupColors.get(groupVal!) ?? this.colorFn(this.statusStr[i]!));

			let colorMap = grouped.get(groupVal!);
			if (!colorMap) {
				colorMap = new Map();
				grouped.set(groupVal!, colorMap);
			}
			let rows = colorMap.get(color!);
			if (!rows) {
				rows = [];
				colorMap.set(color!, rows);
			}
			rows.push(i);
		}

		// ── Phase 5: Reconcile Pixi containers ──
		const activeGroups = new Set(grouped.keys());

		// Remove stale containers
		for (const [name, c] of this.groupContainers) {
			if (!activeGroups.has(name)) {
				c.destroy({ children: true });
				this.groupContainers.delete(name);
			}
		}

		// Create/update containers per group
		for (const [groupName, colorMap] of grouped) {
			let gc = this.groupContainers.get(groupName);
			if (!gc) {
				gc = new Container();
				gc.label = `group:${groupName}`;
				this.groupContainers.set(groupName, gc);
				const insertIdx = Math.max(0, this.container.children.length - 2);
				this.container.addChildAt(gc, insertIdx);
			}

			// Pixi-native visibility — no row iteration needed
			gc.visible = !this.hiddenGroups.has(groupName);

			// Clear old Graphics from this container. The spread is a SNAPSHOT and is load-bearing:
			// `destroy()` removes the child from `gc.children` mid-iteration, so iterating the live
			// array would skip every other child (oxlint's no-useless-spread cannot see that).
			// oxlint-disable-next-line unicorn/no-useless-spread
			for (const child of [...gc.children]) {
				child.destroy();
			}
			gc.removeChildren();

			// Create Graphics per color within the group container
			for (const [color, rows] of colorMap) {
				const g = new Graphics();
				for (const i of rows) {
					this.drawAnnotation(g, i);
				}
				g.fill({ color, alpha: this.style.fillAlpha });
				g.stroke({
					color,
					width: this.style.strokeWidth,
					alpha: this.style.strokeAlpha,
				});
				gc.addChild(g);
			}
		}

		// ── Phase 6: Raster mask overlay sprites ──
		this.syncMasks();
		if (this.meter) this.countDrawn(this.meter, grouped);

		this.highlightGraphics.clear();
		// Redrawn on every sync rather than only when the links change: an endpoint's GEOMETRY moves
		// under us (a vertex drag, an undo, a reload renumbering rows), and an edge left pointing at
		// where a shape used to be is worse than no edge at all.
		this.drawLinks();
		this.markOpening();
		this.app.render();
		this.meter?.abandon();
	}

	/** The item's opening, at the render that follows: pixi draws the outlines and the fills in the first frame after
	 *  the columns were read. */
	private markOpening(): void {
		const opening = this.opening;
		const meter = this.meter;
		if (!opening || !meter || !opening.has('columns read') || opening.has('first frame submitted'))
			return;
		meter.atSubmit((at) => {
			opening.mark('first frame submitted', at);
			opening.mark('fills ready', at);
		});
	}

	/** The item's opening, in pixi's prerender step: once no mask within reach is being decoded or waits for its
	 *  texture, the masks are ready when this render is submitted, and the canvas settled when the GPU finished it. */
	private markSettling(): void {
		const opening = this.opening;
		const meter = this.meter;
		if (!opening || !meter || !opening.has('columns read') || opening.has('masks ready')) return;
		if (this.decoding > 0 || this.maskArrived.length > 0) return;
		meter.atSubmit((at) => opening.mark('masks ready', at));
		meter.atDone((at) => opening.mark('settled', at));
	}

	/** What the sync drew, for the performance readout: the shapes past the culling, by kind, the vertices of their
	 *  polygons, and the Graphics objects they were batched into (one per group and colour). */
	private countDrawn(meter: FrameMeter, grouped: Map<string, Map<number, number[]>>): void {
		let boxes = 0;
		let polygons = 0;
		let vertices = 0;
		let other = 0;
		let graphics = 0;
		for (const colours of grouped.values()) {
			graphics += colours.size;
			for (const rows of colours.values()) {
				for (const i of rows) {
					const kind = this.shapeTypeStr[i];
					const poly = this.polygonCache[i];
					if (kind === 'mask') continue; // counted by the mask pass (`countMasks`)
					if (kind === 'point' || kind === 'line' || kind === 'baseline') other += 1;
					else if (poly && poly.length >= 6 && !this.trackOverrides.has(i)) {
						polygons += 1;
						vertices += poly.length / 2;
					} else boxes += 1;
				}
			}
		}
		const name = this.meterName;
		meter.count(`${name}: boxes`, boxes);
		meter.count(`${name}: polygons`, polygons);
		meter.count(`${name}: polygon vertices`, vertices);
		meter.count(`${name}: points and lines`, other);
		meter.count(`${name}: graphics objects`, graphics);
	}

	/** Typed edges between annotations — the canvas half of a relation.
	 *
	 *  Until this existed a link was visible only as a row in the inspector, so the one thing a
	 *  relation IS — a connection between two things you can see — was the one thing you could not
	 *  see. Indices, not ids, for the reason on the field above.
	 */
	setLinks(links: LinkEdge[]): void {
		this.links = links;
		this.drawLinks();
		this.app.render();
	}

	private drawLinks(): void {
		this.linkGraphics.clear();
		if (!this.table || this.links.length === 0) return;
		const numRows = this.table.numRows;
		for (const link of this.links) {
			// A link whose endpoint is gone is not drawn. `hiddenMask` is the same overlay a local
			// delete writes, so an edge disappears with the shape it pointed at rather than dangling
			// at its last known position.
			if (link.from < 0 || link.to < 0 || link.from >= numRows || link.to >= numRows) continue;
			if (this.hiddenMask[link.from] || this.hiddenMask[link.to]) continue;

			const a = this.getGeometry(link.from);
			const b = this.getGeometry(link.to);
			const ax = a.x + a.w / 2;
			const ay = a.y + a.h / 2;
			const bx = b.x + b.w / 2;
			const by = b.y + b.h / 2;

			const path = linkPath(ax, ay, bx, by);
			if (path === null) continue;

			this.linkGraphics
				.moveTo(path.ax, path.ay)
				.lineTo(path.bx, path.by)
				.stroke({ color: LINK_COLOR, width: LINK_WIDTH, alpha: LINK_ALPHA });
			this.linkGraphics
				.moveTo(path.bx, path.by)
				.lineTo(path.leftX, path.leftY)
				.lineTo(path.rightX, path.rightY)
				.lineTo(path.bx, path.by)
				.fill({ color: LINK_COLOR, alpha: LINK_ALPHA });
		}
	}

	/** Draw a single annotation shape into a Graphics object */
	private drawAnnotation(g: Graphics, i: number): void {
		const st = this.shapeTypeStr[i];
		if (st === 'mask') return; // drawn by the mask overlay layer

		const override = this.dirtyOverrides.get(i);
		if (override) {
			g.poly(override.polygon, true);
			return;
		}

		// The interpolated track box. A rect, not the row's stored polygon: tracks are box
		// keyframes (tracks.ts), and drawing the stale keyframe polygon at an interpolated
		// position would misstate both where the object is and what was authored.
		const trk = this.trackOverrides.get(i);
		if (trk) {
			g.rect(trk.x, trk.y, trk.w, trk.h);
			return;
		}

		if (st === 'point') {
			const scale = this.app.stage.scale.x || 1;
			g.circle(this.xArr[i]!, this.yArr[i]!, 4 / scale);
			return;
		}

		const poly = this.getPolygonSlice(i);
		if ((st === 'line' || st === 'baseline') && poly && poly.length >= 4) {
			g.poly(poly, false); // OPEN polyline — do not close
			return;
		}

		if (poly && poly.length >= 6) {
			g.poly(poly, true);
		} else {
			g.rect(this.xArr[i]!, this.yArr[i]!, this.wArr[i]!, this.hArr[i]!);
		}
	}

	/**
	 * The mask pass (`mask-residency.ts`): decode the masks within the load reach of the view, release the least recently
	 * within reach of those outside the keep band past the cap, and place every kept one at its row's box, tinted by its
	 * row's colour. A mask is a texture decoded from the row's PNG, so one arrives a frame or more after it came within
	 * reach.
	 */
	private syncMasks(): void {
		if (this.shapeTypeStr.length !== this.numRows) return;
		const reachRegion = reachOf(this.viewportBounds);
		const bandRegion = bandOf(this.viewportBounds);
		const reach: number[] = [];
		const band: number[] = [];
		for (let i = 0; i < this.numRows; i++) {
			if (this.shapeTypeStr[i] !== 'mask' || this.hiddenMask[i]) continue;
			if (!this.maskStr[i]?.startsWith('data:')) continue;
			const geo = this.getGeometry(i);
			if (!touches(geo, bandRegion)) continue;
			band.push(i);
			if (touches(geo, reachRegion)) reach.push(i);
		}
		this.lastBand = band;
		const plan = planMasks(reach, band, [...this.maskSprites.keys()], this.maskBytes);
		for (const i of plan.release) this.releaseMask(i);
		// The most recently within reach last: the order the next plan releases in.
		for (const i of reach) {
			const sprite = this.maskSprites.get(i);
			if (sprite === undefined) continue;
			this.maskSprites.delete(i);
			this.maskSprites.set(i, sprite);
		}
		for (const i of plan.load) this.loadMask(i);
		for (const [i, sprite] of this.maskSprites) this.placeMask(i, sprite);
		this.countMasks();
	}

	/** Reserve the row's sprite at once (a second pass does not load it twice) and decode its picture; the bitmap waits
	 *  for its texture in `maskArrived`. */
	private loadMask(i: number): void {
		const sprite = new Sprite();
		sprite.alpha = 0.45;
		this.maskSprites.set(i, sprite);
		this.maskContainer.addChild(sprite);
		this.placeMask(i, sprite);
		const began = perfWorkBegan();
		if (began >= 0) this.decoding += 1;
		void decodeMask(this.maskStr[i]!).then((bitmap) => {
			if (began >= 0) this.decoding -= 1;
			perfWorked('imageDecodes', began);
			if (bitmap === null) {
				// Not a picture the browser decodes: the mask stays empty. An opening that waited for it alone settles
				// at the next render.
				if (this.opening && !this.opening.has('settled')) this.requestRender();
				return;
			}
			this.maskArrived.push({ i, sprite, bitmap });
			this.requestFrame();
		});
	}

	/** pixi's prerender step: the decoded masks waiting get their textures, uploaded by this render. */
	private readonly uploadHook = {
		prerender: (): void => {
			// The meter's own prerender step ran first, so this is inside pixi's render: its time is moved to the
			// frame's prepare, where the rest of the mask pass is.
			const began = this.meter ? performance.now() : 0;
			this.takeArrived();
			this.markSettling();
			this.meter?.carry(began);
		},
	};

	/** Give decoded masks their texture, each uploaded by the render that follows: `UPLOADS_WHILE_MOVING` while the view
	 *  moves, `UPLOADS_AT_REST` while it rests. A mask released or reloaded while it decoded is dropped, and past the
	 *  memory budget the masks outside the keep band are released. How many were given. */
	private takeArrived(): number {
		let given = 0;
		const moving = performance.now() - this.movedAt < MOVING_FOR_MS;
		const take = moving ? UPLOADS_WHILE_MOVING : UPLOADS_AT_REST;
		for (const { i, sprite, bitmap } of this.maskArrived.splice(0, take)) {
			if (sprite.destroyed || this.maskSprites.get(i) !== sprite) {
				bitmap.close();
				continue;
			}
			this.maskBitmaps.set(sprite, bitmap);
			sprite.texture = Texture.from(bitmap);
			const bytes = decodedBytes(bitmap.width, bitmap.height);
			this.maskBytes.set(i, bytes);
			this.keptBytes += bytes;
			this.masksDecoded += 1;
			if (this.everDecoded.has(i)) this.masksReDecoded += 1;
			this.everDecoded.add(i);
			// Placed again on arrival: its geometry may have been edited meanwhile.
			this.placeMask(i, sprite);
			given += 1;
		}
		if (this.keptBytes > MASK_BYTES_BUDGET) {
			const plan = planMasks([], this.lastBand, [...this.maskSprites.keys()], this.maskBytes);
			for (const i of plan.release) this.releaseMask(i);
		}
		if (given > 0) this.countMasks();
		return given;
	}

	/** Put a kept mask at its row's box (a geometry override followed), tinted and shown as its row is. */
	private placeMask(i: number, sprite: Sprite): void {
		const geo = this.getGeometry(i);
		sprite.position.set(geo.x, geo.y);
		if (this.maskBitmaps.has(sprite)) {
			sprite.width = geo.w;
			sprite.height = geo.h;
		}
		sprite.tint = this.colorFn(this.statusStr[i]!);
		sprite.visible = !this.hiddenMask[i];
	}

	/** Release one kept mask: its sprite, its texture and the GPU memory of its source, and its bitmap. */
	private releaseMask(i: number): void {
		const sprite = this.maskSprites.get(i);
		if (sprite === undefined) return;
		this.maskSprites.delete(i);
		this.keptBytes -= this.maskBytes.get(i) ?? 0;
		this.maskBytes.delete(i);
		this.maskBitmaps.get(sprite)?.close();
		this.maskBitmaps.delete(sprite);
		sprite.destroy({ texture: true, textureSource: true });
	}

	private releaseMasks(): void {
		// A Map iterated while its visited entries are deleted visits every other one still.
		for (const i of this.maskSprites.keys()) this.releaseMask(i);
	}

	/** The masks for the performance readout: drawn (decoded, shown and on the screen), kept, and the memory they hold
	 *  against the budget it may exceed only within the keep band (`mask-residency.ts`), decoded and decoded again since
	 *  the table was loaded, and the full syncs a moved view caused. */
	private countMasks(): void {
		const meter = this.meter;
		if (meter === null) return;
		let drawn = 0;
		for (const [i, sprite] of this.maskSprites) {
			if (
				sprite.visible &&
				this.maskBitmaps.has(sprite) &&
				touches(this.getGeometry(i), this.viewportBounds)
			)
				drawn += 1;
		}
		// The masks on the screen still waiting for their picture: what a pan or a zoom has yet to bring.
		let waiting = 0;
		if (this.shapeTypeStr.length === this.numRows) {
			for (let i = 0; i < this.numRows; i++) {
				if (this.shapeTypeStr[i] !== 'mask' || this.hiddenMask[i]) continue;
				if (!this.maskStr[i]?.startsWith('data:')) continue;
				if (!touches(this.getGeometry(i), this.viewportBounds)) continue;
				const sprite = this.maskSprites.get(i);
				if (sprite === undefined || !this.maskBitmaps.has(sprite)) waiting += 1;
			}
		}
		const name = this.meterName;
		meter.count(`${name}: masks drawn`, drawn);
		meter.count(`${name}: masks waiting`, waiting);
		meter.count(`${name}: masks kept`, this.maskSprites.size);
		meter.count(`${name}: masks kept MiB`, Math.round((this.keptBytes / 2 ** 20) * 10) / 10);
		meter.count(`${name}: masks budget MiB`, MASK_BYTES_BUDGET / 2 ** 20);
		meter.count(`${name}: masks decoded`, this.masksDecoded);
		meter.count(`${name}: masks decoded again`, this.masksReDecoded);
		meter.count(`${name}: view re-syncs`, this.viewSyncs);
	}

	/** Shape kind for a row ("rectangle"|"polygon"|"point"|"line"|"baseline"|"mask"|...). */
	getShapeType(index: number): string {
		return this.shapeTypeStr[index] ?? '';
	}

	/** Whether a row is left undrawn at the last sync: a hidden layer, a local delete, or a track's keyframe that another
	 *  row stands for or that is outside its lifespan here. Such a row is not clickable, and has no handles. */
	isHidden(index: number): boolean {
		return this.hiddenMask[index] === 1;
	}

	/** Get geometry for a single annotation — checks dirty overlay first */
	getGeometry(index: number): {
		x: number;
		y: number;
		w: number;
		h: number;
		polygon: number[] | null;
	} {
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
		const trk = this.trackOverrides.get(index);
		if (trk) {
			// Null polygon on purpose — the interpolated position is a BOX; the row's stored
			// polygon belongs to its keyframe, not to this moment.
			return { x: trk.x, y: trk.y, w: trk.w, h: trk.h, polygon: null };
		}
		return {
			x: this.xArr[index]!,
			y: this.yArr[index]!,
			w: this.wArr[index]!,
			h: this.hArr[index]!,
			polygon: this.getPolygonSlice(index),
		};
	}

	/** Light hover highlight (before clicking) */
	hover(index: number | null): void {
		this.hoverGraphics.clear();
		if (index === null || !this.table) {
			this.app.render(); // render-on-demand: clearing must repaint, else ghost
			return;
		}

		const geo = this.getGeometry(index);
		if (geo.polygon && geo.polygon.length >= 6) {
			this.hoverGraphics.poly(geo.polygon, true);
		} else {
			this.hoverGraphics.rect(geo.x, geo.y, geo.w, geo.h);
		}
		this.hoverGraphics.fill({ color: 0x3b82f6, alpha: 0.05 });
		this.hoverGraphics.stroke({ color: 0x3b82f6, width: 1, alpha: 0.6 });
		this.app.render();
	}

	/** Selection highlight */
	highlight(index: number | null): void {
		this.highlightGraphics.clear();
		if (index === null || !this.table) {
			this.app.render(); // render-on-demand: clearing must repaint, else the box ghosts
			return;
		}

		const geo = this.getGeometry(index);
		if (geo.polygon && geo.polygon.length >= 6) {
			this.highlightGraphics.poly(geo.polygon, true);
		} else {
			this.highlightGraphics.rect(geo.x, geo.y, geo.w, geo.h);
		}
		this.highlightGraphics.fill({ color: 0x3b82f6, alpha: 0.06 });
		this.highlightGraphics.stroke({ color: 0x3b82f6, width: 1.5 });
		this.app.render();
	}

	/** Number of rows in the current table */
	getNumRows(): number {
		return this.numRows;
	}

	/** Whether a row is hidden by the current layer filter */
	isVisible(index: number): boolean {
		return !this.hiddenMask[index];
	}

	/** Highlight multiple selected annotations */
	highlightSet(indices: ReadonlySet<number>): void {
		this.highlightGraphics.clear();
		if (!this.table || indices.size === 0) {
			this.app.render(); // render-on-demand: clearing must repaint, else the box ghosts
			return;
		}
		for (const index of indices) {
			const geo = this.getGeometry(index);
			if (geo.polygon && geo.polygon.length >= 6) {
				this.highlightGraphics.poly(geo.polygon, true);
			} else {
				this.highlightGraphics.rect(geo.x, geo.y, geo.w, geo.h);
			}
		}
		this.highlightGraphics.fill({ color: 0x3b82f6, alpha: 0.06 });
		this.highlightGraphics.stroke({ color: 0x3b82f6, width: 1.5 });
		this.app.render();
	}

	/** Smallest visible annotation at point (used for hover + normal click) */
	getAnnotationAtPoint(x: number, y: number): number | null {
		const hits = this.getAllAnnotationsAtPoint(x, y);
		return hits.length > 0 ? hits[0]! : null;
	}

	/** All visible annotations at point, sorted by area ascending (smallest first) */
	getAllAnnotationsAtPoint(x: number, y: number): number[] {
		if (!this.table) return [];

		const hits: { index: number; area: number }[] = [];

		for (let i = 0; i < this.numRows; i++) {
			if (this.hiddenMask[i]) continue;

			const override = this.dirtyOverrides.get(i);
			const trk = override ? undefined : this.trackOverrides.get(i);
			const ax = override ? override.x : trk ? trk.x : this.xArr[i];
			const ay = override ? override.y : trk ? trk.y : this.yArr[i];
			const aw = override ? override.w : trk ? trk.w : this.wArr[i];
			const ah = override ? override.h : trk ? trk.h : this.hArr[i];

			if (x >= ax! && x <= ax! + aw! && y >= ay! && y <= ay! + ah!) {
				// A track-positioned row hit-tests as its interpolated BOX — the stored keyframe
				// polygon lives at another moment and would reject clicks on the visible shape.
				const poly = override?.polygon ?? (trk ? null : this.getPolygonSlice(i));
				if (poly && poly.length >= 6 && !isAxisAlignedRect(poly)) {
					if (!pointInPolygon(x, y, poly)) continue;
				}

				hits.push({ index: i, area: aw! * ah! });
			}
		}

		hits.sort((a, b) => a.area - b.area);
		return hits.map((h) => h.index);
	}

	/** The animation frame asked for, or 0, and what it is for: a render, and a view that moved. */
	private renderFrame = 0;
	private renderAsked = false;
	private viewMoved = false;

	/** Render once in the next animation frame, however many ask before it. */
	private requestRender(): void {
		this.renderAsked = true;
		this.requestFrame();
	}

	/** One frame for everything asked since the last, rendering at most once: a view that left the shapes' region syncs
	 *  them, or one within it runs the mask pass alone. Decoded masks get their textures in the prerender of whatever
	 *  render comes next (`uploadHook`), a few each (`takeArrived`): while the view moves, the stage renders
	 *  each step itself, so this frame adds no render for them; once it rests, this frame renders until none wait. */
	private requestFrame(): void {
		if (this.renderFrame !== 0) return;
		// With the readout on, the frame is asked for now, and the ask is the meter's only once a render follows: a
		// frame that only places masks draws nothing and answers no ask.
		const asked = this.meter ? performance.now() : 0;
		this.renderFrame = requestAnimationFrame(() => {
			this.renderFrame = 0;
			const moved = this.viewMoved;
			const render = this.renderAsked;
			this.viewMoved = false;
			this.renderAsked = false;
			const view = this.viewportBounds;
			if (moved && view !== null && !within(view, this.shapeReach)) {
				this.viewSyncs += 1;
				this.meter?.request(asked);
				// Set past the setter: a rebuild a moved view asks for is nobody's edit.
				this.stale = true;
				this.sync(true); // renders
			} else {
				if (moved) {
					// The mask pass a moved view asks for renders nothing itself: with the readout on, its time is
					// carried into the prepare of the frame that draws what it placed.
					const began = this.meter ? performance.now() : 0;
					this.syncMasks();
					this.meter?.carry(began);
				}
				if (render || (!moved && this.maskArrived.length > 0)) {
					this.meter?.request(asked);
					this.app.render();
				}
			}
			if (this.maskArrived.length > 0) this.requestFrame();
		});
	}

	destroy(): void {
		if (this.renderFrame !== 0) cancelAnimationFrame(this.renderFrame);
		this.renderFrame = 0;
		this.app.renderer.runners.prerender.remove(this.uploadHook);
		for (const { bitmap } of this.maskArrived.splice(0)) bitmap.close();
		this.releaseMasks();
		for (const [, c] of this.groupContainers) {
			c.destroy({ children: true });
		}
		this.groupContainers.clear();
		this.hoverGraphics.destroy();
		this.highlightGraphics.destroy();
		this.container.destroy({ children: true });
	}

	/** Get polygon vertices for row i (pre-cached, no Arrow decode) */
	getPolygonSlice(i: number): number[] | null {
		return this.polygonCache[i] ?? null;
	}
}

/** A mask's picture, decoded to a bitmap pixi's WebGPU renderer uploads as it is (`copyExternalImageToTexture`; an
 *  `<img>` it would draw into a 2D canvas first, and warn that it did): from its bytes in one step, which the browser
 *  decodes off the main thread. Null when there are no bytes or the browser cannot decode them. */
async function decodeMask(data: string): Promise<ImageBitmap | null> {
	const bytes = maskBytes(data);
	if (bytes === null) return null;
	try {
		return await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
	} catch {
		return null;
	}
}
