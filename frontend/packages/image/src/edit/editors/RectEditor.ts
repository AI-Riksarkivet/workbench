import type { Draft } from '../draft.ts';
import { HIT_THRESHOLD_PX } from '../../labels/geometry.ts';
import {
	handleCursor,
	type HandlePosition,
	hitTestHandles,
	keepInFrame,
	leastSide,
	rectHandles,
	resizeByHandle,
} from '../interaction/geometry.ts';
import {
	type Editor,
	type GeometryUpdate,
	HANDLE_FILL,
	HANDLE_SIZE_PX,
	type HandleId,
	type InteractionContext,
	STROKE_COLOR,
} from '../interaction/types.ts';

const HOVER_HANDLE_SCALE = 1.4;
const HOVER_COLOR = 0x2563eb; // blue-600

export class RectEditor implements Editor {
	private ctx: InteractionContext;
	private readonly handles: Draft;
	private _attached = false;
	private _dragging = false;
	private index = -1;

	private cx = 0;
	private cy = 0;
	private cw = 0;
	private ch = 0;

	// Hover state
	private _hoveredHandle: HandlePosition | null = null;

	private dragHandle: HandlePosition = 'body';
	private dragStartX = 0;
	private dragStartY = 0;
	private origX = 0;
	private origY = 0;
	private origW = 0;
	private origH = 0;

	onChange?: (index: number, updates: GeometryUpdate) => void;

	constructor(ctx: InteractionContext) {
		this.ctx = ctx;
		this.handles = ctx.draft();
	}

	attach(
		index: number,
		x: number,
		y: number,
		w: number,
		h: number,
		_polygon: ArrayLike<number> | null,
	): void {
		this.index = index;
		this.cx = x;
		this.cy = y;
		this.cw = w;
		this.ch = h;
		this._attached = true;
		this._hoveredHandle = null;
		this.renderHandles();
	}

	detach(): void {
		this._attached = false;
		this._dragging = false;
		this._hoveredHandle = null;
		this.handles.clear();
		this.ctx.requestRender();
	}

	isAttached(): boolean {
		return this._attached;
	}

	hitTestHandle(x: number, y: number): HandleId | null {
		if (!this._attached) return null;

		const threshold = HIT_THRESHOLD_PX / this.ctx.getViewportScale();
		const hList = rectHandles(this.cx, this.cy, this.cw, this.ch);
		const hit = hitTestHandles(x, y, hList, threshold);
		const prevHover = this._hoveredHandle;

		if (hit) {
			this.ctx.setCursor(handleCursor(hit));
			if (prevHover !== hit) {
				this._hoveredHandle = hit;
				this.renderHandles();
			}
			return { type: 'rect', position: hit };
		}

		if (x >= this.cx && x <= this.cx + this.cw && y >= this.cy && y <= this.cy + this.ch) {
			this.ctx.setCursor('move');
			if (prevHover !== null) {
				this._hoveredHandle = null;
				this.renderHandles();
			}
			return { type: 'body' };
		}

		// Nothing hit — clear hover
		if (prevHover !== null) {
			this._hoveredHandle = null;
			this.renderHandles();
		}
		return null;
	}

	startDrag(handle: HandleId, x: number, y: number): void {
		this.dragHandle = handle.type === 'rect' ? handle.position : 'body';
		this.dragStartX = x;
		this.dragStartY = y;
		this.origX = this.cx;
		this.origY = this.cy;
		this.origW = this.cw;
		this.origH = this.ch;
		this._dragging = true;
	}

	drag(x: number, y: number): void {
		if (!this._dragging) return;

		const from = { x: this.origX, y: this.origY, w: this.origW, h: this.origH };
		const by = { dx: x - this.dragStartX, dy: y - this.dragStartY };
		const frame = this.ctx.getFrame();
		const resized = resizeByHandle(from, this.dragHandle, by, {
			shift: this.ctx.getModifiers().shift,
			least: leastSide(this.ctx.getViewportScale()),
			frame,
		});
		// Held within the picture: a moved box slides along its edge, a square of a dragged one's sides is cut at it.
		const moved = this.dragHandle === 'body';
		const r = frame ? keepInFrame(resized, frame, moved ? 'shift' : 'cut') : resized;

		this.cx = r.x;
		this.cy = r.y;
		this.cw = r.w;
		this.ch = r.h;

		this.renderHandles();
	}

	endDrag(): void {
		this._dragging = false;
		this.ctx.setCursor('default');
	}

	isDragging(): boolean {
		return this._dragging;
	}

	getGeometry(): GeometryUpdate | null {
		if (!this._attached) return null;
		return {
			x: this.cx,
			y: this.cy,
			w: this.cw,
			h: this.ch,
			polygon: [
				this.cx,
				this.cy,
				this.cx + this.cw,
				this.cy,
				this.cx + this.cw,
				this.cy + this.ch,
				this.cx,
				this.cy + this.ch,
			],
		};
	}

	renderHandles(): void {
		if (!this._attached) return;

		this.handles.clear();

		// Rectangle outline
		this.handles.rect(this.cx, this.cy, this.cw, this.ch, { stroke: STROKE_COLOR, width: 2 });

		// Handle squares, the same size on screen at every zoom — hovered handle is larger and colored
		const hList = rectHandles(this.cx, this.cy, this.cw, this.ch);
		for (const h of hList) {
			const isHovered = this._hoveredHandle === h.pos;
			this.handles.handle(
				h.x,
				h.y,
				isHovered ? HANDLE_SIZE_PX * HOVER_HANDLE_SCALE : HANDLE_SIZE_PX,
				{
					fill: isHovered ? HOVER_COLOR : HANDLE_FILL,
					stroke: STROKE_COLOR,
					width: 1.5,
				},
			);
		}

		this.ctx.requestRender();
	}

	destroy(): void {
		this.handles.clear();
	}
}
