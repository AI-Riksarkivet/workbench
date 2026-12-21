/**
 * The atlas's pictures, drawn (#45): a second pipeline of the scatter's renderer, on the scatter's surface and camera,
 * drawing one textured quad per laid-out cell over the dots. Every picture is a layer of ONE texture array of
 * {@link TILE_CAP} tiles of {@link TILE_PX} texels, made when the switch goes on and destroyed when it goes off, so
 * the GPU memory the pictures take is fixed whatever the dataset. A quad reads its point's state as a dot does (a
 * dimmed one at the dimmed opacity, noise at the noise opacity, a hidden one not at all), is framed in its point's
 * colour, and carries the number of points it stands for, drawn from a digit strip made once. A lost device takes the
 * tiles with it: the scatter makes the layer again on the next one, and its pictures are asked for again. The pipeline
 * is `atlas-pictures.pipeline.ts`, the device's own (`#lib/gpu/core/pipelines.ts`), which this layer fills with its
 * resources through a bind group of its own.
 */
import { vertexBufferFor, writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
import { d, type RenderPipeline, type Root, type Uniform } from '#lib/gpu/core/shaders.ts';
import type { RenderPass, SurfaceGpu } from '#lib/gpu/core/surface.ts';
import { TILE_CAP, TILE_PX } from './atlas-thumbs.ts';
import { ScatterUniforms } from './scatter-uniforms.ts';
import {
	digitsTexture,
	picturesLayout,
	program,
	STRIDE,
	thumbLayout,
	ThumbUniforms,
	tilesTexture,
} from './atlas-pictures.pipeline.ts';

/** A digit's cell and the frame's width, in css px. */
const GLYPH_W = 7;
const GLYPH_H = 12;
const BORDER = 1.5;

export interface DrawnThumb {
	x: number;
	y: number;
	halfX: number;
	halfY: number;
	tile: number;
	/** The share of the tile's width and height the picture fills. */
	uvW: number;
	uvH: number;
	state: number;
	count: number;
	rgb: readonly [number, number, number];
}

export class ThumbLayer {
	readonly #gpu: SurfaceGpu;
	readonly #root: Root;
	readonly #uniforms: Uniform<typeof ScatterUniforms>;
	readonly #tiles;
	#digits;
	readonly #thumbUniforms: Uniform<typeof ThumbUniforms>;
	#pipeline: RenderPipeline;
	#instances: VertexBuffer<typeof thumbLayout> | null = null;
	#count = 0;

	constructor(gpu: SurfaceGpu, uniforms: Uniform<typeof ScatterUniforms>, dpr: number) {
		const { root } = gpu;
		this.#gpu = gpu;
		this.#root = root;
		this.#uniforms = uniforms;
		this.#tiles = tilesTexture(root);
		this.#thumbUniforms = root.createUniform(ThumbUniforms);
		[this.#digits, this.#pipeline] = this.#drawnAt(dpr);
	}

	/** The count's digits and the border drawn at `dpr`, and the pipeline reading them with the tiles. */
	#drawnAt(dpr: number): [ReturnType<typeof digitsTexture>, RenderPipeline] {
		const root = this.#root;
		const strip = digitStrip(dpr);
		const digits = digitsTexture(root, strip.width, strip.height);
		digits.write(strip);
		this.#thumbUniforms.write({
			glyph: d.vec2f(strip.width / 10, strip.height),
			border: BORDER * dpr,
		});
		const pipeline = pipelinesOf(this.#gpu, program).with(
			root.createBindGroup(picturesLayout, {
				u: this.#uniforms,
				view: this.#gpu.view,
				t: this.#thumbUniforms,
				tiles: this.#tiles.createView(d.texture2dArray(d.f32)),
				digits: digits.createView(d.texture2d(d.f32)),
				smp: root.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
			}),
		);
		return [digits, pipeline];
	}

	/** The canvas's ratio changed: the digits and the border are drawn again at `dpr`. The pictures in the tiles are kept
	 *  as they are, read again by nobody: a tile is sampled to the quad's size at any ratio. */
	rescale(dpr: number): void {
		const old = this.#digits;
		[this.#digits, this.#pipeline] = this.#drawnAt(dpr);
		old.destroy();
	}

	/** Copy a decoded picture into `tile`; answers the share of the tile it fills. */
	upload(tile: number, bitmap: ImageBitmap): { uvW: number; uvH: number } {
		const width = Math.min(TILE_PX, bitmap.width);
		const height = Math.min(TILE_PX, bitmap.height);
		this.#tiles.write(bitmap, { origin: [0, 0, tile], size: [width, height], fit: 'clip' });
		return { uvW: width / TILE_PX, uvH: height / TILE_PX };
	}

	/** The quads to draw, written whole: at most `TILE_CAP` of them. */
	setInstances(list: readonly DrawnThumb[]): void {
		const n = Math.min(list.length, TILE_CAP);
		this.#count = n;
		this.#instances = vertexBufferFor(thumbLayout, this.#instances, TILE_CAP, (schema) =>
			this.#root.createBuffer(schema).$usage('vertex'),
		);
		if (n === 0) return;
		const bytes = new ArrayBuffer(n * STRIDE);
		const f32 = new Float32Array(bytes);
		const u32 = new Uint32Array(bytes);
		const u8 = new Uint8Array(bytes);
		for (let i = 0; i < n; i++) {
			const t = list[i]!;
			const w = (i * STRIDE) / 4;
			f32[w] = t.x;
			f32[w + 1] = t.y;
			f32[w + 2] = t.halfX;
			f32[w + 3] = t.halfY;
			f32[w + 4] = t.uvW;
			f32[w + 5] = t.uvH;
			u32[w + 6] = t.tile;
			u32[w + 7] = t.state;
			u32[w + 8] = t.count;
			const o = i * STRIDE + 36;
			u8[o] = t.rgb[0];
			u8[o + 1] = t.rgb[1];
			u8[o + 2] = t.rgb[2];
			u8[o + 3] = 255;
		}
		writeBytes(this.#root, this.#instances, u8);
	}

	get count(): number {
		return this.#count;
	}

	/** Draw the quads into `pass`, after the dots. */
	draw(pass: RenderPass): void {
		if (this.#count === 0 || !this.#instances) return;
		this.#pipeline.with(thumbLayout, this.#instances).with(pass).draw(6, this.#count);
	}

	destroy(): void {
		this.#instances?.destroy();
		this.#instances = null;
		this.#thumbUniforms.buffer.destroy();
		this.#tiles.destroy();
		this.#digits.destroy();
		this.#count = 0;
	}
}

/** The digits 0 to 9, white on transparent, each in a cell of its own, at the map's device pixel ratio. */
function digitStrip(dpr: number): OffscreenCanvas {
	const gw = Math.ceil(GLYPH_W * dpr);
	const gh = Math.ceil(GLYPH_H * dpr);
	const canvas = new OffscreenCanvas(gw * 10, gh);
	const ctx = canvas.getContext('2d');
	if (ctx) {
		ctx.fillStyle = '#fff';
		ctx.font = `600 ${Math.round(10.5 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		for (let digit = 0; digit < 10; digit++) {
			ctx.fillText(String(digit), digit * gw + gw / 2, gh / 2 + 0.5 * dpr);
		}
	}
	return canvas;
}
