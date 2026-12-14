import type { Draft } from '#lib/gpu/draw/draft.ts';
import { pointInPolygon } from '../interaction/geometry.js';
import {
	type CommitShape,
	CURSOR_DRAW,
	type InteractionContext,
	STROKE_COLOR,
	type Tool,
} from '../interaction/types.js';
import type { AnnotationLayer } from '../layer/AnnotationLayer.js';

const MIN_DIST_SQ = 9; // 3px² — minimum squared distance between sampled points

export class LassoTool implements Tool {
	readonly name = 'lasso';
	private readonly preview: Draft;
	private ctx: InteractionContext;
	private shapes: AnnotationLayer;
	private points: number[] = [];
	private drawing = false;

	onCommit?: (shape: CommitShape) => void;
	onLassoComplete?: (indices: number[]) => void;

	constructor(ctx: InteractionContext, shapes: AnnotationLayer) {
		this.ctx = ctx;
		this.shapes = shapes;
		this.preview = ctx.draft();
	}

	onPointerDown(x: number, y: number): boolean {
		this.drawing = true;
		this.points = [x, y];
		this.ctx.setCursor(CURSOR_DRAW);
		return true;
	}

	onPointerMove(x: number, y: number): void {
		if (!this.drawing) return;
		const lastX = this.points[this.points.length - 2];
		const lastY = this.points[this.points.length - 1];
		const dx = x - lastX!;
		const dy = y - lastY!;
		if (dx * dx + dy * dy >= MIN_DIST_SQ) {
			this.points.push(x, y);
		}
		this.renderPreview();
	}

	onPointerUp(_x: number, _y: number): void {
		if (!this.drawing) return;
		this.drawing = false;

		if (this.points.length < 6) {
			this.cancel();
			return;
		}

		const indices = this.findAnnotationsInside();
		this.preview.clear();
		this.points = [];
		this.ctx.requestRender();
		this.onLassoComplete?.(indices);
	}

	onDoubleClick(_x: number, _y: number): void {}

	onKeyDown(key: string): void {
		if (key === 'Escape') this.cancel();
	}

	/** The gesture the press began is the whole shape, so it is given up as Escape gives it up. */
	onPointerCancel(): void {
		this.cancel();
	}

	cancel(): void {
		this.preview.clear();
		this.points = [];
		this.drawing = false;
		this.ctx.requestRender();
	}

	destroy(): void {
		this.preview.clear();
	}

	private findAnnotationsInside(): number[] {
		const lasso = this.points;
		const results: number[] = [];
		const n = this.shapes.getNumRows();
		for (let i = 0; i < n; i++) {
			if (!this.shapes.isVisible(i)) continue;
			const geo = this.shapes.getGeometry(i);
			const cx = geo.x + geo.w / 2;
			const cy = geo.y + geo.h / 2;
			if (pointInPolygon(cx, cy, lasso)) {
				results.push(i);
			}
		}
		return results;
	}

	private renderPreview(): void {
		this.preview.clear();
		if (this.points.length < 4) return;
		// The path so far, open, over a light fill of the area it goes round.
		this.preview.polyline(this.points, false, {
			stroke: STROKE_COLOR,
			strokeAlpha: 0.8,
			width: 1.5,
			fill: STROKE_COLOR,
			fillAlpha: 0.04,
		});
		this.ctx.requestRender();
	}
}
