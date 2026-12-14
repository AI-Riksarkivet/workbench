import type { Draft } from '#lib/gpu/draw/draft.ts';
import { type CommitShape, type InteractionContext, type Tool } from '../interaction/types.js';
import { boundsFromPolygon, simplifyPath, traceMaskContour } from '../interaction/geometry.js';
import { MAX_MASK_SIDE, encodeMask } from '#lib/gpu/labels/mask-rle.ts';

interface Stroke {
	erase: boolean;
	pts: number[]; // flat [x0,y0,x1,y1,...] in world coords
}

const MIN_DIST_SQ = 4;
const ADD_COLOR = 0x22c55e;
const ERASE_COLOR = 0xef4444;

/**
 * Brush — paint a raster mask. Drag to add (union of stamps along the path),
 * hold Alt (or set `erasing`) to subtract. Strokes accumulate into ONE mask;
 * double-click or Enter commits, Escape cancels.
 *
 * Within a mask, overlapping add-strokes are an idempotent boolean union;
 * eraser strokes are the inverse (destination-out). Masks are per-instance and
 * independent (instance segmentation — masks may overlap across annotations).
 *
 * The mask raster is rendered with a 2D offscreen canvas (deterministic
 * source-over / destination-out compositing) and committed as the run lengths
 * of the bounding-box crop (`#lib/gpu/labels/mask-rle.ts`), a pixel in it wherever the brush
 * touched it (alpha not zero). The crop is kept within the picture, and one wider
 * or taller than a mask may be (`MAX_MASK_SIDE`) is refused with `onRefuse`'s
 * words rather than committed, since the annotator would refuse every save that
 * carried it. The live preview is the strokes drawn as the stage's own draft, as wide as the brush on the picture.
 */
export class BrushTool implements Tool {
	readonly name = 'brush';
	private readonly preview: Draft;
	/** Brush radius in world (image) units. */
	radius = 10;
	/** Eraser sub-mode (Alt held also erases). */
	erasing = false;
	/** "instance" = each commit is its own mask; "semantic" = one class per pixel (merged by the store). */
	maskMode: 'instance' | 'semantic' = 'instance';
	/** "mask" = commit a raster mask; "polygon" = vectorize the painted region to a polygon. */
	output: 'mask' | 'polygon' = 'mask';
	/** Douglas–Peucker tolerance for mask→polygon vectorization (higher = simpler). */
	simplifyTolerance = 1.5;

	private ctx: InteractionContext;
	private strokes: Stroke[] = [];
	private current: Stroke | null = null;

	onCommit?: (shape: CommitShape) => void;
	/** Told, in words for the reader, why a painted mask was not committed. */
	onRefuse?: (text: string) => void;

	constructor(ctx: InteractionContext) {
		this.ctx = ctx;
		this.preview = ctx.draft();
	}

	onPointerDown(x: number, y: number): boolean {
		const erase = this.erasing || this.ctx.getModifiers().alt;
		this.current = { erase, pts: [x, y] };
		this.strokes.push(this.current);
		this.renderPreview();
		return true;
	}

	onPointerMove(x: number, y: number): void {
		if (!this.current) return;
		const pts = this.current.pts;
		const dx = x - pts[pts.length - 2]!;
		const dy = y - pts[pts.length - 1]!;
		if (dx * dx + dy * dy >= MIN_DIST_SQ) {
			pts.push(x, y);
			this.renderPreview();
		}
	}

	onPointerUp(_x: number, _y: number): void {
		this.current = null;
	}

	/** The stroke under the pointer is given up; the strokes painted before it stay. */
	onPointerCancel(): void {
		if (!this.current) return;
		this.strokes = this.strokes.filter((s) => s !== this.current);
		this.current = null;
		this.renderPreview();
	}

	onDoubleClick(_x: number, _y: number): void {
		this.commitMask();
	}

	onKeyDown(key: string): void {
		if (key === 'Escape') this.cancel();
		if (key === 'Enter') this.commitMask();
	}

	cancel(): void {
		this.strokes = [];
		this.current = null;
		this.preview.clear();
		this.ctx.requestRender();
	}

	destroy(): void {
		this.preview.clear();
	}

	private bounds(): { x: number; y: number; w: number; h: number } | null {
		let minX = Infinity,
			minY = Infinity,
			maxX = -Infinity,
			maxY = -Infinity;
		let any = false;
		for (const s of this.strokes) {
			if (s.erase) continue;
			for (let i = 0; i < s.pts.length; i += 2) {
				any = true;
				minX = Math.min(minX, s.pts[i]!);
				minY = Math.min(minY, s.pts[i + 1]!);
				maxX = Math.max(maxX, s.pts[i]!);
				maxY = Math.max(maxY, s.pts[i + 1]!);
			}
		}
		if (!any) return null;
		const r = this.radius;
		let x = Math.floor(minX - r);
		let y = Math.floor(minY - r);
		let right = Math.ceil(maxX + r);
		let bottom = Math.ceil(maxY + r);
		// Paint past the picture's edge covers nothing of it: the crop stops there.
		const frame = this.ctx.getFrame();
		if (frame) {
			x = Math.max(x, 0);
			y = Math.max(y, 0);
			right = Math.min(right, Math.ceil(frame.width));
			bottom = Math.min(bottom, Math.ceil(frame.height));
		}
		return { x, y, w: right - x, h: bottom - y };
	}

	private commitMask(): void {
		const b = this.bounds();
		if (!b || b.w < 1 || b.h < 1) {
			this.cancel();
			return;
		}
		if (b.w > MAX_MASK_SIDE || b.h > MAX_MASK_SIDE) {
			this.cancel();
			this.onRefuse?.(
				`A mask is at most ${MAX_MASK_SIDE} pixels wide and tall; this one is ${b.w} × ${b.h}. Paint it as smaller masks.`,
			);
			return;
		}

		const canvas = document.createElement('canvas');
		canvas.width = b.w;
		canvas.height = b.h;
		const octx = canvas.getContext('2d');
		if (!octx) {
			this.cancel();
			return;
		}

		octx.strokeStyle = '#ffffff';
		octx.fillStyle = '#ffffff';
		octx.lineCap = 'round';
		octx.lineJoin = 'round';
		octx.lineWidth = this.radius * 2;

		for (const s of this.strokes) {
			octx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
			octx.beginPath();
			octx.moveTo(s.pts[0]! - b.x, s.pts[1]! - b.y);
			if (s.pts.length <= 2) {
				// single tap → a dot
				octx.arc(s.pts[0]! - b.x, s.pts[1]! - b.y, this.radius, 0, Math.PI * 2);
				octx.fill();
			} else {
				for (let i = 2; i < s.pts.length; i += 2) {
					octx.lineTo(s.pts[i]! - b.x, s.pts[i + 1]! - b.y);
				}
				octx.stroke();
			}
		}

		const reset = () => {
			this.strokes = [];
			this.current = null;
			this.preview.clear();
			this.ctx.requestRender();
		};

		const img = octx.getImageData(0, 0, b.w, b.h);
		// Output = polygon → vectorize the painted region (contour trace + simplify).
		if (this.output === 'polygon') {
			// The outline runs through the middle of the brush's anti-aliased edge.
			const local = traceMaskContour(img.data, b.w, b.h, 128);
			if (local.length >= 6) {
				const world = new Array<number>(local.length);
				for (let i = 0; i < local.length; i += 2) {
					world[i] = local[i]! + b.x;
					world[i + 1] = local[i + 1]! + b.y;
				}
				const simplified = simplifyPath(world, this.simplifyTolerance);
				if (simplified.length >= 6) {
					const bb = boundsFromPolygon(simplified);
					reset();
					this.onCommit?.({
						type: 'polygon',
						x: bb.x,
						y: bb.y,
						width: bb.w,
						height: bb.h,
						polygon: simplified,
					});
					return;
				}
			}
			// Trace failed (e.g. eraser-only) → fall through to a raster mask.
		}

		const mask = encodeMask(img.data, b.w, b.h);
		reset();
		this.onCommit?.({
			type: 'mask',
			x: b.x,
			y: b.y,
			width: b.w,
			height: b.h,
			polygon: null,
			mask,
			maskHeight: b.h,
			maskWidth: b.w,
			maskMode: this.maskMode,
		});
	}

	private renderPreview(): void {
		this.preview.clear();
		for (const s of this.strokes) {
			const color = s.erase ? ERASE_COLOR : ADD_COLOR;
			if (s.pts.length >= 4) {
				this.preview.polyline(s.pts, false, {
					stroke: color,
					strokeAlpha: 0.3,
					width: this.radius * 2,
					imageUnits: true,
				});
			} else {
				this.preview.circle(s.pts[0]!, s.pts[1]!, this.radius, {
					fill: color,
					fillAlpha: 0.3,
					imageUnits: true,
				});
			}
		}
		this.ctx.requestRender();
	}
}
