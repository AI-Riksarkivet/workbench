/**
 * The names and icons a canvas draws, as rasters in one texture: each text or icon is drawn once by the browser's own
 * 2-D canvas, at the canvas's pixel ratio and in the page's own face (so its shaping and its scripts are the page's),
 * and kept while the canvas draws it. The texture is fixed ({@link RASTER_BYTES}) whatever the dataset; when it is full
 * it is emptied, and the names drawn now are made again.
 */
import type { Root } from '#lib/gpu/core/shaders.ts';
import { BORDER_ROOM } from './placement.ts';
import { rasterTexture } from './text.pipeline.ts';

const WIDTH = 2048;
const HEIGHT = 1024;
/** The GPU memory a canvas's names and icons take: two bytes a texel. */
export const RASTER_BYTES = WIDTH * HEIGHT * 2;
/** The border drawn around a text, CSS px. */
const BORDER = 2.5;

/** A raster's place in the texture, in texels. */
export interface Raster {
	x: number;
	y: number;
	width: number;
	height: number;
}

export class TextAtlas {
	readonly #root: Root;
	readonly texture;
	#ratio: number;
	#face: string;
	readonly #context: OffscreenCanvasRenderingContext2D | null;
	readonly #rasters = new Map<string, Raster>();
	readonly #widths = new Map<string, number>();
	// The shelf rasters are laid along, left to right, a new one below when it is full.
	#x = 0;
	#y = 0;
	#tallest = 0;

	constructor(root: Root, ratio: number, face: string) {
		this.#root = root;
		this.#ratio = ratio;
		this.#face = face;
		this.texture = rasterTexture(root, WIDTH, HEIGHT);
		this.#context = new OffscreenCanvas(WIDTH, 256).getContext('2d', { willReadFrequently: true });
	}

	/** Forget every raster: the texture is full, or the ratio or the face the text is drawn in changed. */
	reset(ratio = this.#ratio): void {
		if (ratio !== this.#ratio) this.#widths.clear();
		this.#ratio = ratio;
		this.#rasters.clear();
		this.#x = this.#y = this.#tallest = 0;
	}

	/** The page's face arrived after the first texts were measured: everything is measured and drawn again. */
	faceLoaded(): void {
		this.#widths.clear();
		this.reset();
	}

	#font(px: number): string {
		return `400 ${px * this.#ratio}px ${this.#face}`;
	}

	/** How large `text` is drawn at `px`, CSS px, its border's room included. */
	measure(text: string, px: number): { width: number; height: number } {
		const key = `${px}|${text}`;
		let width = this.#widths.get(key);
		if (width === undefined) {
			const context = this.#context;
			if (!context) return { width: 0, height: 0 };
			context.font = this.#font(px);
			width = context.measureText(text).width / this.#ratio;
			this.#widths.set(key, width);
		}
		return {
			width: Math.ceil(width) + 2 * BORDER_ROOM,
			height: Math.ceil(px * 1.35) + 2 * BORDER_ROOM,
		};
	}

	/** `text`'s raster at `px`; null when the texture is full. */
	text(text: string, px: number): Raster | null {
		return this.#held(`t${px}|${text}`, () => {
			const { width, height } = this.measure(text, px);
			return this.#draw(width, height, (context) => {
				const r = this.#ratio;
				context.font = this.#font(px);
				context.textBaseline = 'alphabetic';
				context.lineJoin = 'round';
				context.lineWidth = 2 * BORDER * r;
				const at = [BORDER_ROOM * r, Math.round((height / 2 + px * 0.35) * r)] as const;
				context.strokeStyle = '#0f0';
				context.strokeText(text, ...at);
				context.fillStyle = '#ff0';
				context.fillText(text, ...at);
			});
		});
	}

	/** The icon of `paths` (a 24-unit grid, stroked), `px` CSS px across; null when the texture is full. */
	icon(name: string, paths: readonly string[], px: number): Raster | null {
		return this.#held(`i${px}|${name}`, () =>
			this.#draw(px, px, (context) => {
				const unit = (px * this.#ratio) / 24;
				context.scale(unit, unit);
				context.lineWidth = 2.4;
				context.lineCap = context.lineJoin = 'round';
				context.strokeStyle = '#ff0';
				for (const path of paths) context.stroke(new Path2D(path));
			}),
		);
	}

	#held(key: string, make: () => Raster | null): Raster | null {
		const held = this.#rasters.get(key);
		if (held) return held;
		const made = make();
		if (made) this.#rasters.set(key, made);
		return made;
	}

	/** Draw a `width` by `height` CSS px raster and copy it into the texture. */
	#draw(
		width: number,
		height: number,
		paint: (context: OffscreenCanvasRenderingContext2D) => void,
	): Raster | null {
		const context = this.#context;
		const w = Math.min(WIDTH, Math.ceil(width * this.#ratio));
		const h = Math.min(256, Math.ceil(height * this.#ratio));
		if (!context || w === 0 || h === 0) return null;
		if (this.#x + w > WIDTH) {
			this.#x = 0;
			this.#y += this.#tallest + 1;
			this.#tallest = 0;
		}
		if (this.#y + h > HEIGHT) return null;
		context.save();
		context.fillStyle = '#000';
		context.fillRect(0, 0, w, h);
		paint(context);
		context.restore();
		const { data } = context.getImageData(0, 0, w, h);
		const bytes = new Uint8Array(w * h * 2);
		for (let i = 0; i < w * h; i++) {
			bytes[i * 2] = data[i * 4]!;
			bytes[i * 2 + 1] = data[i * 4 + 1]!;
		}
		const place = { x: this.#x, y: this.#y, width: w, height: h };
		this.#root.device.queue.writeTexture(
			{ texture: this.#root.unwrap(this.texture), origin: [place.x, place.y] },
			bytes,
			{ bytesPerRow: w * 2 },
			[w, h],
		);
		// A texel apart, so a name turned along its edge samples none of its neighbour's.
		this.#x += w + 1;
		this.#tallest = Math.max(this.#tallest, h);
		return place;
	}

	destroy(): void {
		this.texture.destroy();
	}
}
