import { DraftLayer } from '#lib/gpu/draw/draft-layer.ts';
import type { AnnotationLayer, ShapeStage } from '../layer/AnnotationLayer.js';
import type { Tool as ToolType } from '../types.js';
import { RectEditor } from '../editors/RectEditor.js';
import { PolygonEditor } from '../editors/PolygonEditor.js';
import { MagneticTool } from '../tools/MagneticTool.js';
import { PolygonTool } from '../tools/PolygonTool.js';
import { RectTool } from '../tools/RectTool.js';
import { LassoTool } from '../tools/LassoTool.js';
import { PencilTool } from '../tools/PencilTool.js';
import { PointTool } from '../tools/PointTool.js';
import { LineTool } from '../tools/LineTool.js';
import { BrushTool } from '../tools/BrushTool.js';
import { isAxisAlignedRect, type Frame } from './geometry.js';
import {
	type CommitShape,
	CURSOR_DRAW,
	type Editor,
	type GeometryUpdate,
	type InteractionContext,
	type Modifiers,
	type Tool,
	type ToolView,
} from './types.js';

/** How far, in the canvas's pixels, a press may travel and still be a click rather than a drag: a mouse's hand is
 *  steadier than a pen's or a finger's. The keyboard's cursor moves by whole steps, so any move of it is a drag. */
const CLICK_SLOP_PX = { mouse: 3, pen: 8, touch: 8, keyboard: 0 } as const;

/** What pressed: a pointer of a kind (`PointerEvent.pointerType`), or the keyboard's cursor. */
type PressedBy = keyof typeof CLICK_SLOP_PX;

/**
 * The labeling canvas's pointer: the drawing tools, the editors of the selected shape, selection, hover and the lasso.
 * Each tool and editor draws its live preview into a draft of its own (`#lib/gpu/draw/draft.ts`), all of them one
 * layer of the image stage drawn over the shapes (`DraftLayer`), so a preview is drawn in the same pass as the picture
 * and the labels, at the animation frame after the pointer moved.
 */
export class InteractionManager {
	private readonly view: ToolView;
	private readonly stage: ShapeStage;
	private readonly drafts = new DraftLayer();
	private readonly removeDrafts: () => void;
	private shapes: AnnotationLayer;
	private tools = new Map<string, Tool>();
	private activeTool: Tool | null = null;
	private _toolName: ToolType = 'select';
	private brushTool!: BrushTool;

	private rectEditor: RectEditor;
	private polygonEditor: PolygonEditor;
	private activeEditor: Editor | null = null;

	private selectedIndex: number | null = null;
	private selectedSet = new Set<number>();
	private modifiers: Modifiers = { shift: false, ctrl: false, alt: false };
	private _editMode = false;

	// Pointer capture ID — tracked so we can release on pointerup/pointerleave
	private capturedPointerId: number | null = null;
	/** The pointer whose press a tool, a handle or a selection took, until its release or its cancel: only that
	 *  pointer's release ends the gesture, and only its cancel gives it up. */
	private pressPointerId: number | null = null;
	/** A press on the body of the selected shape while a relation is armed: a drag moves the shape, a click (a release
	 *  within `CLICK_SLOP_PX` of the press) is a pick of it, offered to the relation as a click on its name chip is. */
	private pickOnClick: { index: number; x: number; y: number; slopPx: number } | null = null;

	// Alt+Click cycling state
	private lastCycleX = -Infinity;
	private lastCycleY = -Infinity;
	private cycleHits: number[] = [];
	private cycleIndex = 0;

	onCommit?: (shape: CommitShape) => void;
	/** Fires when a drawing tool declines to commit a gesture, with the reason in words for the reader. */
	onRefuse?: (text: string) => void;
	onSelect?: (index: number | null) => void;
	onChange?: (index: number, updates: GeometryUpdate) => void;
	/** Fires as a press is taken by a drawing tool or by a handle of the selected shape, before either acts on it: the
	 *  press begins a shape or an edit of one. A canvas whose picture moves in time stops it there. */
	onGestureStart?: () => void;
	/** Fires when a CV tool's lazy init (corner detection over the still) completes. */
	onCvToolReady?: (tool: 'magnetic') => void;
	/** Fires when the magnetic cursor snaps onto / off a detected corner. */
	onMagneticSnap?: (snapped: boolean) => void;

	// The still image the magnetic tool reads pixels from. Set by the viewer after the
	// backdrop loads; null for video frames (CV tools stay unavailable).
	private imageSource: HTMLImageElement | null = null;
	// Tools whose (a-few-hundred-ms) initWithImage has been fired — one init per image.
	private readonly cvInitialized = new Set<string>();

	/** The picture's size, read when a box is drawn or edited so it is kept within it (`keepInFrame`); set by the viewer
	 *  that owns the picture, whose size a video learns only with its first frame. */
	frameOf: (() => Frame | null) | null = null;

	constructor(view: ToolView, stage: ShapeStage, shapes: AnnotationLayer) {
		this.view = view;
		this.stage = stage;
		this.shapes = shapes;
		// Added after the labels' layers, so every preview is drawn over every shape.
		this.removeDrafts = stage.addLayer(this.drafts);

		const ctx = this.createContext();

		const rectTool = new RectTool(ctx);
		rectTool.onCommit = (shape) => this.onCommit?.(shape);
		this.tools.set('rect', rectTool);

		const polygonTool = new PolygonTool(ctx);
		polygonTool.onCommit = (shape) => this.onCommit?.(shape);
		this.tools.set('polygon', polygonTool);

		// No edge-trace tool: opencv-js's IntelligentScissorsMB binding answers 1-point contours for every
		// parameterization (measured in-browser on 5.0.0; 4.12 does not initialize), and the engine carries no
		// OpenCV (tools/corners.ts). An edge-trace tool is live-wire pathfinding written here.
		const magneticTool = new MagneticTool(ctx);
		magneticTool.onCommit = (shape) => this.onCommit?.(shape);
		magneticTool.onSnapChange = (snapped) => this.onMagneticSnap?.(snapped);
		this.tools.set('magnetic', magneticTool);

		const pencilTool = new PencilTool(ctx);
		pencilTool.onCommit = (shape) => this.onCommit?.(shape);
		this.tools.set('pencil', pencilTool);

		const pointTool = new PointTool(ctx);
		pointTool.onCommit = (shape) => this.onCommit?.(shape);
		this.tools.set('point', pointTool);

		const lineTool = new LineTool(ctx);
		lineTool.onCommit = (shape) => this.onCommit?.(shape);
		this.tools.set('line', lineTool);

		this.brushTool = new BrushTool(ctx);
		this.brushTool.onCommit = (shape) => this.onCommit?.(shape);
		this.brushTool.onRefuse = (text) => this.onRefuse?.(text);
		this.tools.set('brush', this.brushTool);

		const lassoTool = new LassoTool(ctx, shapes);
		lassoTool.onLassoComplete = (indices) => {
			this.selectedSet.clear();
			for (const idx of indices) this.selectedSet.add(idx);
			const primary = indices.length > 0 ? indices[indices.length - 1]! : null;
			this.selectedIndex = primary;
			this.shapes.highlightSet(this.selectedSet);
			this.onSelect?.(primary);
			// Keep lasso active — user can draw again without re-selecting the tool
		};
		this.tools.set('lasso', lassoTool);

		this.rectEditor = new RectEditor(ctx);
		// onChange fires every drag frame — DON'T update Arrow table here
		// The editor's renderHandles() provides visual feedback
		this.rectEditor.onChange = () => {};

		this.polygonEditor = new PolygonEditor(ctx);
		this.polygonEditor.onChange = () => {};

		this.setupEvents();
	}

	get currentTool(): ToolType {
		return this._toolName;
	}

	/** Current Brush options — the engine is the source of truth; the UI mirrors this. */
	get brushOptions(): {
		output: 'mask' | 'polygon';
		maskMode: 'instance' | 'semantic';
		erasing: boolean;
		radius: number;
	} {
		return {
			output: this.brushTool.output,
			maskMode: this.brushTool.maskMode,
			erasing: this.brushTool.erasing,
			radius: this.brushTool.radius,
		};
	}

	/** Provide the still image the CV tools read (call after the backdrop loads).
	 *  CV inits are lazy — nothing loads until a CV tool is first activated. */
	setImageSource(image: HTMLImageElement | null): void {
		this.imageSource = image;
		this.cvInitialized.clear(); // a new image needs fresh cost maps / keypoints
	}

	/** True when the CV tools can work here (a still image is loaded). */
	get cvCapable(): boolean {
		return this.imageSource !== null;
	}

	setTool(tool: ToolType): void {
		this.activeTool?.cancel();
		this._toolName = tool;
		this.activeTool = tool === 'select' || tool === 'pan' ? null : (this.tools.get(tool) ?? null);

		// Lazy-init the magnetic tool on first activation (corner detection is only
		// paid when used). The tool no-ops snapping until ready, so firing async is safe.
		if (tool === 'magnetic' && this.imageSource) {
			if (!this.cvInitialized.has(tool)) {
				this.cvInitialized.add(tool);
				const t = this.tools.get(tool) as MagneticTool;
				void t
					.initWithImage(this.imageSource)
					.then(() => this.onCvToolReady?.(tool))
					.catch((e: unknown) => {
						this.cvInitialized.delete(tool); // allow a retry on the next activation
						console.error(`${tool} tool init failed:`, e);
					});
			}
		}

		// Set cursor for the active tool
		if (tool === 'pan') {
			this.canvas.style.cursor = 'grab';
		} else {
			this.canvas.style.cursor = this.activeTool ? CURSOR_DRAW : 'default';
		}
	}

	/** A shape is being moved or resized under the pointer now: a reload of the rows would take it from under the
	 *  person's hand, so a save waits for the release. */
	get gesturing(): boolean {
		return this.capturedPointerId !== null || this.activeEditor?.isDragging() === true;
	}

	/** Set edit mode — when false, no editing, no handles, view only */
	setEditMode(enabled: boolean): void {
		this._editMode = enabled;
		if (!enabled) {
			this.activeEditor?.detach();
			this.activeEditor = null;
			this.shapes.setDragged(null);
		}
	}

	/** Set Brush tool options (radius, eraser, mask mode, vector/raster output). */
	setBrushOptions(opts: {
		radius?: number;
		erasing?: boolean;
		maskMode?: 'instance' | 'semantic';
		output?: 'mask' | 'polygon';
	}): void {
		if (opts.radius !== undefined) this.brushTool.radius = opts.radius;
		if (opts.erasing !== undefined) this.brushTool.erasing = opts.erasing;
		if (opts.maskMode !== undefined) this.brushTool.maskMode = opts.maskMode;
		if (opts.output !== undefined) this.brushTool.output = opts.output;
	}

	select(index: number | null, addToSelection = false): void {
		this.activeEditor?.detach();
		this.activeEditor = null;
		this.shapes.hover(null);
		this.shapes.setDragged(null);

		if (addToSelection && index !== null) {
			// Ctrl+click: toggle in selection set
			if (this.selectedSet.has(index)) {
				this.selectedSet.delete(index);
				index =
					this.selectedSet.size > 0 ? [...this.selectedSet][this.selectedSet.size - 1]! : null;
			} else {
				this.selectedSet.add(index);
			}
		} else if (index !== null) {
			// Normal click: replace selection
			this.selectedSet.clear();
			this.selectedSet.add(index);
		} else {
			this.selectedSet.clear();
		}

		this.selectedIndex = index;

		// Attach editor only in edit mode
		if (index !== null && this._editMode) this.attachEditor(index);

		this.shapes.highlightSet(this.selectedSet);
		this.onSelect?.(index);
	}

	/** Whether a press on the shape at `index` is taken for something other than choosing it (an armed relation's
	 *  endpoint): then the selection, its handles and what the page shows of it stay as they are. Set by the
	 *  controller. */
	takesPick: ((index: number) => boolean) | null = null;

	/** A person picked the shape at `index` (on the picture, or by its name chip): an armed relation takes it as an
	 *  endpoint (`takesPick`), else it is selected, added to the selection with `add`. */
	pick(index: number, add = false): void {
		if (!this.takesPick?.(index)) this.select(index, add);
	}

	/** Whether a selected shape takes edits; one that does not (a locked track) is selected without handles. Set by the
	 *  controller. */
	canEdit: ((index: number) => boolean) | null = null;

	/** The editor for the shape at `index`, at its geometry now: none for a point, for a shape not drawn here (a track
	 *  outside the picture at the playhead), for a row with no place on the picture (a time region, a whole-item tag), or
	 *  for one that takes no edits. */
	private attachEditor(index: number): void {
		if (
			this.shapes.isHidden(index) ||
			!this.shapes.hasPlace(index) ||
			this.canEdit?.(index) === false
		)
			return;
		const { x, y, w, h, polygon } = this.shapes.getGeometry(index);
		const st = this.shapes.getShapeType(index);

		if (st === 'point') {
			// Points have no resizable geometry — no editor box.
		} else if (st === 'mask') {
			// Raster masks: a bounding-box editor lets you move/resize (and Delete)
			// the mask. The sprite follows the geometry override (see syncMasks).
			this.rectEditor.attach(index, x, y, w, h, null);
			this.activeEditor = this.rectEditor;
		} else if (
			st === 'line' ||
			st === 'baseline' ||
			(polygon && polygon.length >= 6 && !isAxisAlignedRect(polygon))
		) {
			// Open polylines + free-form polygons → vertex editor (NOT a rect resize box).
			this.polygonEditor.attach(index, x, y, w, h, polygon);
			this.activeEditor = this.polygonEditor;
		} else {
			// Axis-aligned rectangles + oriented boxes → rect resize editor.
			this.rectEditor.attach(index, x, y, w, h, null);
			this.activeEditor = this.rectEditor;
		}
	}

	/**
	 * The selection's handles again, where its shape is drawn now: a track's box moves with the playhead, and leaves the
	 * picture at an outside keyframe, where it has none. Nothing changes under a drag in progress.
	 */
	refreshEditor(): void {
		if (this.activeEditor?.isDragging()) return;
		this.activeEditor?.detach();
		this.activeEditor = null;
		if (this.selectedIndex !== null && this._editMode) this.attachEditor(this.selectedIndex);
		this.shapes.highlightSet(this.selectedSet);
	}

	getSelectedIndex(): number | null {
		return this.selectedIndex;
	}

	getSelectedSet(): ReadonlySet<number> {
		return this.selectedSet;
	}

	cancel(): void {
		this.activeTool?.cancel();
		this.activeEditor?.detach();
		this.activeEditor = null;
		this.selectedIndex = null;
		this.shapes.setDragged(null);
		this.shapes.highlight(null);
	}

	updateHandles(): void {
		this.activeEditor?.renderHandles();
	}

	/** Convert selected rect to polygon (enables vertex editing) */
	convertToPolygon(): boolean {
		if (this.selectedIndex === null) return false;
		if (this.activeEditor !== this.rectEditor) return false;

		const { x, y, w, h } = this.shapes.getGeometry(this.selectedIndex);
		const polygon = [x, y, x + w, y, x + w, y + h, x, y + h];

		// Switch to polygon editor
		this.rectEditor.detach();
		this.polygonEditor.attach(this.selectedIndex, x, y, w, h, polygon);
		this.activeEditor = this.polygonEditor;

		// Emit change so the store gets the polygon points
		this.onChange?.(this.selectedIndex, { x, y, w, h, polygon });
		return true;
	}

	/** Forward key events from page component — tools handle Escape, Backspace */
	handleKeyDown(key: string): void {
		this.activeTool?.onKeyDown(key);
	}

	/** The keyboard's press given up (Escape): one that was still a click on the selected shape picks nothing and leaves
	 *  the shape where it is. */
	giveUpClick(): void {
		if (this.pickOnClick === null) return;
		this.pickOnClick = null;
		if (this.activeEditor?.isDragging()) this.abandonDrag();
	}

	destroy(): void {
		this.removeEvents();
		for (const tool of this.tools.values()) tool.destroy();
		this.rectEditor.destroy();
		this.polygonEditor.destroy();
		this.removeDrafts();
		this.drafts.close();
	}

	// --- Private ---

	/** Persist the active editor's geometry to the dirty overlay + re-render. */
	private persistActiveEditorGeometry(): void {
		if (this.selectedIndex === null || !this.activeEditor) return;
		const geo = this.activeEditor.getGeometry();
		if (!geo) return;
		this.shapes.setOverride(this.selectedIndex, {
			x: geo.x,
			y: geo.y,
			w: geo.w,
			h: geo.h,
			polygon: geo.polygon ?? [],
		});
		// Re-sync the batch renderer to show the updated geometry
		this.shapes.sync();
		// Drawn again as the selection, at its new place.
		this.shapes.setDragged(null);
		// Propagate the FINAL geometry (drag-end, not per-frame) so a binding layer can
		// persist it — the per-frame editor onChange stays no-op'd.
		this.onChange?.(this.selectedIndex, geo);
	}

	private createContext(): InteractionContext {
		return {
			draft: () => this.drafts.draft(),
			getViewportScale: () => this.view.zoom,
			getFrame: () => this.frameOf?.() ?? null,
			getModifiers: () => this.modifiers,
			setCursor: (cursor: string) => {
				this.canvas.style.cursor = cursor;
			},
			requestRender: () => this.stage.requestDraw(),
		};
	}

	/** Single source of truth for coordinate transform */
	private screenToWorld(sx: number, sy: number): { x: number; y: number } {
		const { zoom, panX, panY } = this.view;
		return { x: (sx - panX) / zoom, y: (sy - panY) / zoom };
	}

	private get canvas(): HTMLElement {
		return this.view.pointerTarget;
	}

	/**
	 * Convert pointer event to world coordinates.
	 * Always recompute getBoundingClientRect() — it's ~0.01ms and avoids
	 * stale-rect bugs when toolbar/sidebar shifts the canvas position
	 * without triggering a resize.
	 */
	private worldCoords(e: PointerEvent | MouseEvent): {
		x: number;
		y: number;
	} {
		const rect = this.canvas.getBoundingClientRect();
		return this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
	}

	private setupEvents(): void {
		// Capture phase — fires BEFORE ImageView's bubble-phase handlers
		// Must use stopImmediatePropagation (not stopPropagation) to block
		// bubble-phase listeners on the SAME element.
		this.canvas.addEventListener('pointerdown', this.onPointerDown, true);
		this.canvas.addEventListener('pointermove', this.onPointerMove, true);
		this.canvas.addEventListener('pointerup', this.onPointerUp, true);
		this.canvas.addEventListener('pointercancel', this.onPointerCancel, true);
		this.canvas.addEventListener('pointerleave', this.onPointerLeave, true);
		this.canvas.addEventListener('dblclick', this.onDoubleClick, true);
	}

	private removeEvents(): void {
		this.canvas.removeEventListener('pointerdown', this.onPointerDown, true);
		this.canvas.removeEventListener('pointermove', this.onPointerMove, true);
		this.canvas.removeEventListener('pointerup', this.onPointerUp, true);
		this.canvas.removeEventListener('pointercancel', this.onPointerCancel, true);
		this.canvas.removeEventListener('pointerleave', this.onPointerLeave, true);
		this.canvas.removeEventListener('dblclick', this.onDoubleClick, true);
	}

	private onPointerDown = (e: PointerEvent): void => {
		if (e.button !== 0) return;
		// Sync modifiers from the actual event — robust against focus-dependent
		// keydown handlers (Alt+click vertex-delete, Ctrl+click multi-select, etc.).
		this.modifiers.shift = e.shiftKey;
		this.modifiers.ctrl = e.ctrlKey || e.metaKey;
		this.modifiers.alt = e.altKey;
		const { x, y } = this.worldCoords(e);
		const by = e.pointerType === 'pen' || e.pointerType === 'touch' ? e.pointerType : 'mouse';
		const claimed = this.pressAt(x, y, by);
		if (claimed === null) return;
		this.pressPointerId = e.pointerId;
		// Capture phase: stopImmediatePropagation keeps ImageView's bubble-phase pan off this press.
		e.stopImmediatePropagation();
		if (claimed === 'handle') {
			this.canvas.setPointerCapture(e.pointerId);
			this.capturedPointerId = e.pointerId;
		}
	};

	private onPointerMove = (e: PointerEvent): void => {
		// Early return: nothing active and no editor → skip coord calculation
		if (
			!this.activeEditor?.isDragging() &&
			this.activeTool === null &&
			!this.activeEditor?.isAttached()
		) {
			if (this._toolName === 'select') {
				const { x, y } = this.worldCoords(e);
				const hit = this.shapes.getAnnotationAtPoint(x, y);
				this.canvas.style.cursor = hit !== null ? 'pointer' : 'default';
				// Hover highlight — show light fill before clicking
				this.shapes.hover(hit !== this.selectedIndex ? hit : null);
			}
			return;
		}
		const { x, y } = this.worldCoords(e);
		// Block ImageView's pan on the same element while a drag or a tool owns the pointer.
		if (this.moveAt(x, y)) e.stopImmediatePropagation();
	};

	private onPointerUp = (e: PointerEvent): void => {
		// A release of no press taken here (a pan's), or of one the browser cancelled, ends nothing here.
		if (e.pointerId !== this.pressPointerId) return;
		this.pressPointerId = null;
		// With the performance readout on, an edit is timed from here to the frame that rebuilds for what this
		// release changed.
		const meter = this.shapes.meter;
		meter?.pointerUp(e.timeStamp);
		try {
			// Release pointer capture if we own it
			if (this.capturedPointerId !== null) {
				try {
					this.canvas.releasePointerCapture(this.capturedPointerId);
				} catch {
					/* pointer already released */
				}
				this.capturedPointerId = null;
			}
			const { x, y } = this.worldCoords(e);
			// Block ImageView from resetting the cursor after a drag or a tool's gesture.
			if (this.releaseAt(x, y)) e.stopImmediatePropagation();
		} finally {
			meter?.released();
		}
	};

	/**
	 * The browser took the pointer of a press taken here from the page (a native drag, a touch turned into a scroll): no
	 * release follows, so the gesture the press began is given up (the tool's `onPointerCancel`), and a handle's drag
	 * leaves the shape where it was, so no stroke stays open for the next move to extend and no half-made edit is
	 * written. The stage's own pan ends on the same event (`ImageView`).
	 */
	private onPointerCancel = (e: PointerEvent): void => {
		if (e.pointerId !== this.pressPointerId) return;
		this.pressPointerId = null;
		if (this.capturedPointerId !== null) {
			try {
				this.canvas.releasePointerCapture(this.capturedPointerId);
			} catch {
				/* pointer already released */
			}
			this.capturedPointerId = null;
		}
		this.pickOnClick = null;
		if (this.activeEditor?.isDragging()) this.abandonDrag();
		this.activeTool?.onPointerCancel();
	};

	/**
	 * The keyboard's pointer: the same press, move and release a pointer makes, at a point in image space. The canvas
	 * moves a cursor with the arrow keys and presses with Space, so every tool that a pointer drives is driven from the
	 * keyboard through the very path the pointer takes (WCAG 2.2 2.1.1).
	 */
	pointerAt(phase: 'down' | 'move' | 'up', x: number, y: number): void {
		this.modifiers = { shift: false, ctrl: false, alt: false };
		if (phase === 'down') this.pressAt(x, y, 'keyboard');
		else if (phase === 'move') this.moveAt(x, y);
		else this.releaseAt(x, y);
	}

	/** Image space to the canvas's own pixels: where the keyboard's cursor is drawn. */
	worldToScreen(x: number, y: number): { x: number; y: number } {
		const { zoom, panX, panY } = this.view;
		return { x: x * zoom + panX, y: y * zoom + panY };
	}

	/** A press at a world point. Answers what took it: an editor's handle (a drag the pointer is captured for), the
	 *  drawing tool, a selection, or nothing (the press is the pan's). */
	private pressAt(x: number, y: number, by: PressedBy): 'handle' | 'tool' | 'select' | null {
		// A press is a new gesture: no click of one before it is still pending.
		this.pickOnClick = null;
		// 1. Editor handle drag
		if (this.activeEditor?.isAttached()) {
			const handle = this.activeEditor.hitTestHandle(x, y);
			// While a relation is armed, another shape drawn over the selected one (a caption inside a figure) is a target
			// for it before it is the selected shape's body to move; a resize or vertex handle keeps its press.
			// The selected shape's own body is still its to drag: only a press released where it began picks it.
			if (this.takesPick !== null && (handle === null || handle.type === 'body')) {
				const hit = this.shapes.getAnnotationAtPoint(x, y);
				if (hit !== null && hit !== this.selectedIndex && this.takesPick(hit)) return 'select';
				if (hit !== null && hit === this.selectedIndex && handle !== null)
					this.pickOnClick = { index: hit, x, y, slopPx: CLICK_SLOP_PX[by] };
			}
			if (handle) {
				// Alt+click a polygon vertex → delete it (needs >3 vertices).
				if (
					this.modifiers.alt &&
					handle.type === 'vertex' &&
					this.activeEditor === this.polygonEditor
				) {
					if (this.polygonEditor.deleteVertex(handle.index)) {
						this.persistActiveEditorGeometry();
					}
					return 'select';
				}
				this.onGestureStart?.();
				// The shape where it was is drawn dimmed while its editor draws it under the pointer.
				this.shapes.setDragged(this.selectedIndex);
				this.activeEditor.startDrag(handle, x, y);
				return 'handle';
			}
		}

		// 2. Drawing tool
		if (this.activeTool) {
			this.onGestureStart?.();
			this.activeTool.onPointerDown(x, y);
			return 'tool';
		}

		// 3. Select tool — click to select, then drag handles/body on next interaction
		if (this._toolName === 'select') {
			// Alt+Click: cycle through overlapping annotations at this point
			if (this.modifiers.alt) {
				const hits = this.shapes.getAllAnnotationsAtPoint(x, y);
				if (hits.length > 0) {
					// Reset cycle if click position moved
					const dx = x - this.lastCycleX;
					const dy = y - this.lastCycleY;
					if (dx * dx + dy * dy > 25 || hits.length !== this.cycleHits.length) {
						this.cycleHits = hits;
						this.cycleIndex = 0;
					} else {
						this.cycleIndex = (this.cycleIndex + 1) % this.cycleHits.length;
					}
					this.lastCycleX = x;
					this.lastCycleY = y;
					this.pick(this.cycleHits[this.cycleIndex]!);
					return 'select';
				}
			}

			const hit = this.shapes.getAnnotationAtPoint(x, y);
			if (hit !== null) {
				this.pick(hit, this.modifiers.ctrl);
				return 'select';
			}
			this.select(null);
		}
		return null;
	}

	/** A move at a world point; true when a drag or the drawing tool took it. */
	private moveAt(x: number, y: number): boolean {
		if (this.activeEditor?.isDragging()) {
			if (this.pickOnClick !== null) {
				// Within the slop the press may still be a click: the shape does not move until it is a drag.
				if (!this.beyondClick(this.pickOnClick, x, y)) return true;
				this.pickOnClick = null;
			}
			this.activeEditor.drag(x, y);
			if (this.shapes.dragCarries()) {
				const at = this.activeEditor.getGeometry();
				if (at) this.shapes.dragTo(at);
			}
			return true;
		}
		if (this.activeTool) {
			this.activeTool.onPointerMove(x, y);
			return true;
		}
		// Editor attached but not dragging — show handle cursors on hover
		if (this.activeEditor?.isAttached() && !this.activeEditor.hitTestHandle(x, y)) {
			const hit = this.shapes.getAnnotationAtPoint(x, y);
			this.canvas.style.cursor = hit !== null ? 'pointer' : 'default';
		}
		return false;
	}

	/** A release at a world point; true when it ended a drag or the drawing tool's gesture. */
	private releaseAt(x: number, y: number): boolean {
		const click = this.pickOnClick;
		this.pickOnClick = null;
		if (click !== null && this.activeEditor?.isDragging() && !this.beyondClick(click, x, y)) {
			// A click, not a drag: the shape stays where it was and the press is the relation's pick.
			this.abandonDrag();
			this.takesPick?.(click.index);
			return true;
		}
		if (this.activeEditor?.isDragging()) {
			this.activeEditor.drag(x, y);
			this.activeEditor.endDrag();
			// Write to dirty overlay — Arrow table NOT rebuilt
			// Table only rebuilds on Save (when we POST to server anyway)
			this.persistActiveEditorGeometry();
			return true;
		}
		if (this.activeTool) {
			this.activeTool.onPointerUp(x, y);
			return true;
		}
		return false;
	}

	/** Whether a pointer at (x, y) has left the press at `from` by more than a click's slop, in the canvas's pixels. */
	private beyondClick(
		from: { x: number; y: number; slopPx: number },
		x: number,
		y: number,
	): boolean {
		const slop = from.slopPx / this.view.zoom;
		return Math.abs(x - from.x) > slop || Math.abs(y - from.y) > slop;
	}

	/** End the editor's drag with the shape left as stored: nothing written, its handles back where they were. */
	private abandonDrag(): void {
		this.activeEditor?.endDrag();
		this.shapes.setDragged(null);
		this.refreshEditor();
	}

	/** End drag if pointer leaves canvas (safety net for non-captured events) */
	private onPointerLeave = (_e: PointerEvent): void => {
		// If we have pointer capture, events keep flowing — no action needed.
		// Only handle the case where drag is active WITHOUT capture (shouldn't happen, but safety).
		if (this.capturedPointerId !== null) return;
		this.pickOnClick = null;
		if (this.activeEditor?.isDragging()) {
			this.activeEditor.endDrag();
			this.shapes.setDragged(null);
		}
	};

	private onDoubleClick = (e: MouseEvent): void => {
		if (this.activeTool) {
			e.stopImmediatePropagation();
			const { x, y } = this.worldCoords(e);
			this.activeTool.onDoubleClick(x, y);
		}
	};
}
